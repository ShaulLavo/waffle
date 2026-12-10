import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { EINTR, EIO } from "../core/control/errno.ts";
import { DescriptorTable } from "../core/descriptors.ts";
import { controlLoad, controlStore, TaggedCells } from "../proc/control.ts";
import {
  collectDirectoryProcess,
  confirmDirectoryProcess,
  directoryState,
  reserveDirectoryProcess,
  reserveDirectorySpawn,
} from "../proc/directory.ts";
import { claimOutcome, hasWaitStopEvent, OutcomeCell } from "../proc/outcome.ts";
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
  cancelIncompleteCatchableStop,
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
  mirrorSignalDisposition,
  publishSignal,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SIGNAL_SEALED,
  SignalClaim,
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
import type { RuntimeWorkerMessage } from "../browser/worker.ts";
import type { SignalStopWorkerRequest } from "./fixtures/signal-stop-worker.ts";
import { standaloneRuntimeProcess } from "./fixtures/standalone-runtime-process.ts";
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

function spyOnceOnSignalLoad(targetState: TaggedCells, targetSignal: number, onHit: () => void) {
  const origLoad = TaggedCells.prototype.load;
  let fired = false;
  const spy = spyOn(TaggedCells.prototype, "load").mockImplementation(function (
    this: TaggedCells,
    index = 0,
  ) {
    if (fired || this !== targetState || index !== targetSignal) return origLoad.call(this, index);
    fired = true;
    onHit();
    return origLoad.call(this, index);
  });
  cleanup.push(() => {
    spy.mockRestore();
  });
  return {
    restore: () => spy.mockRestore(),
    get fired() {
      return fired;
    },
  };
}

function spyOnceOnOutcomeCheck(
  targetOutcome: OutcomeCell,
  shouldFire: () => boolean,
  onHit: () => void,
) {
  const origCheck = OutcomeCell.prototype.check;
  let fired = false;
  const spy = spyOn(OutcomeCell.prototype, "check").mockImplementation(function (
    this: OutcomeCell,
  ) {
    const sameCell =
      this.buffer === targetOutcome.buffer && this.byteOffset === targetOutcome.byteOffset;
    if (fired || !sameCell || !shouldFire()) return origCheck.call(this);
    fired = true;
    onHit();
    return origCheck.call(this);
  });
  cleanup.push(() => {
    spy.mockRestore();
  });
  return {
    restore: () => spy.mockRestore(),
    get fired() {
      return fired;
    },
  };
}

function spawnLeaderAndThread(env: ReturnType<typeof makeS2a2OwnerEnv>, root: OwnerRoot) {
  const job = directoryState(env.root).job;
  const leaderPid = env.root.pid;
  const groupId = env.identities.pid();
  const leaderHandle = reserveDirectorySpawn(
    env.root,
    groupId,
    job,
    leaderPid,
    undefined,
    false,
    "independent",
    "process",
    { pgid: groupId, sid: leaderPid },
  );
  const leaderRow = directoryState(leaderHandle);
  addLogicalMember(root, groupId, leaderHandle.slot, groupId, 1, leaderRow);

  const threadPid = env.identities.pid();
  const threadHandle = reserveDirectorySpawn(
    leaderHandle,
    threadPid,
    job,
    leaderPid,
    undefined,
    false,
    "independent",
    "thread",
    { pgid: groupId, sid: leaderPid },
  );
  const threadRow = directoryState(threadHandle);
  addLogicalMember(root, groupId, threadHandle.slot, threadPid, 1, threadRow);
  return { groupId, leaderHandle, leaderRow, threadPid, threadHandle, threadRow };
}

function assertDequeueExitNoDoubleDelivery(
  env: ReturnType<typeof makeS2a2OwnerEnv>,
  root: OwnerRoot,
  sig: number,
  reapAfterExit: boolean,
): void {
  const pair = spawnLeaderAndThread(env, root);
  controlStore(pair.leaderRow.signals.signalState, sig, SignalDisposition.HANDLE);
  controlStore(pair.threadRow.signals.signalState, sig, SignalDisposition.HANDLE);
  let dequeued = 0;
  const dqSpy = spyOnceOnOutcomeCheck(
    pair.leaderRow.signals.outcome,
    () => (controlLoad(pair.leaderRow.signals.signalState, sig) & SIGNAL_PENDING) !== 0,
    () => {
      dequeued = takeSignal(pair.leaderRow.signals.signalState, pair.leaderRow.signals.interrupt);
      claimOutcome(pair.leaderRow.signals.outcome, { kind: "exited", code: 0 });
      if (!reapAfterExit) return;
      confirmDirectoryProcess(pair.leaderHandle);
      collectDirectoryProcess(pair.leaderHandle);
    },
  );
  const res = deliverLogicalJobControlSignal(
    root,
    pair.groupId,
    [pair.leaderRow, pair.threadRow],
    sig,
  );
  dqSpy.restore();
  expect(dqSpy.fired).toBe(true);
  expect(dequeued).toBe(sig);
  expect(res.delivered).toBe(true);
  expect(res.handled).toBe(true);
  if (sig === Signal.SIGTSTP) expect(res.pids).toEqual([pair.groupId]);
  expect((controlLoad(pair.threadRow.signals.signalState, sig) & SIGNAL_PENDING) === 0).toBe(true);
  expect(controlLoad(pair.threadRow.signals.interrupt, 0)).toBe(0);
}

function assertExitWithoutDequeueRedirects(
  env: ReturnType<typeof makeS2a2OwnerEnv>,
  root: OwnerRoot,
  sig: number,
): void {
  const pair = spawnLeaderAndThread(env, root);
  controlStore(pair.leaderRow.signals.signalState, sig, SignalDisposition.HANDLE);
  controlStore(pair.threadRow.signals.signalState, sig, SignalDisposition.HANDLE);
  if (sig === Signal.SIGCONT) {
    deliverLogicalJobControlSignal(
      root,
      pair.groupId,
      [pair.leaderRow, pair.threadRow],
      Signal.SIGSTOP,
    );
    expect(isLogicalProcessStopped(root, pair.groupId)).toBe(true);
  }
  const wdSpy = spyOnceOnOutcomeCheck(
    pair.leaderRow.signals.outcome,
    () => (controlLoad(pair.leaderRow.signals.signalState, sig) & SIGNAL_PENDING) !== 0,
    () => claimOutcome(pair.leaderRow.signals.outcome, { kind: "exited", code: 0 }),
  );
  const res = deliverLogicalJobControlSignal(
    root,
    pair.groupId,
    [pair.leaderRow, pair.threadRow],
    sig,
  );
  wdSpy.restore();
  expect(wdSpy.fired).toBe(true);
  expect(res.delivered).toBe(true);
  expect(res.handled).toBe(true);
  if (sig === Signal.SIGTSTP) expect(res.pids).toEqual([pair.threadPid]);
  expect(isLogicalProcessStopped(root, pair.groupId)).toBe(false);
  expect(controlLoad(pair.threadRow.signals.jobStop!, 0)).toBe(0);
  expect((controlLoad(pair.leaderRow.signals.signalState, sig) & SIGNAL_PENDING) === 0).toBe(true);
  expect(controlLoad(pair.leaderRow.signals.interrupt, 0)).toBe(0);
  expect((controlLoad(pair.threadRow.signals.signalState, sig) & SIGNAL_PENDING) !== 0).toBe(true);
  expect(controlLoad(pair.threadRow.signals.interrupt, 0)).toBe(sig);
}

function assertCasCommitDequeueReapNoDoubleDelivery(
  env: ReturnType<typeof makeS2a2OwnerEnv>,
  root: OwnerRoot,
  sig: number,
): void {
  const pair = spawnLeaderAndThread(env, root);
  const leaderState = pair.leaderRow.signals.signalState as TaggedCells;
  controlStore(leaderState, sig, SignalDisposition.HANDLE);
  controlStore(pair.threadRow.signals.signalState, sig, SignalDisposition.HANDLE);

  // Guard #1: if any trailing TaggedCells.check() ran on leaderState AFTER the CAS installed
  // SIGNAL_PENDING, inject dequeue + exit + reap right there so a regression to post-CAS check()
  // throws SRCH and fails with double delivery.
  const origCheck = TaggedCells.prototype.check;
  let postCasStateChecks = 0;
  let inTestDequeue = false;
  const checkSpy = spyOn(TaggedCells.prototype, "check").mockImplementation(function (
    this: TaggedCells,
  ) {
    const pendingNow =
      !inTestDequeue &&
      this === leaderState &&
      (Number(this.peek(sig) & 0xffffffffn) & SIGNAL_PENDING) !== 0;
    if (!pendingNow) return origCheck.call(this);
    postCasStateChecks++;
    inTestDequeue = true;
    try {
      takeSignal(leaderState, pair.leaderRow.signals.interrupt);
      claimOutcome(pair.leaderRow.signals.outcome, { kind: "exited", code: 0 });
      confirmDirectoryProcess(pair.leaderHandle);
      collectDirectoryProcess(pair.leaderHandle);
    } finally {
      inTestDequeue = false;
    }
    return origCheck.call(this);
  });
  cleanup.push(() => {
    checkSpy.mockRestore();
  });

  // Guard #2: right after the hardware CAS in compareExchangeCommitted succeeds (before
  // publishSignal returns), dequeue via takeSignal, exit, and reap the leader.
  const origCasCommitted = TaggedCells.prototype.compareExchangeCommitted;
  let casHit = false;
  let dequeued = 0;
  const casSpy = spyOn(TaggedCells.prototype, "compareExchangeCommitted").mockImplementation(
    function (this: TaggedCells, index: number, expected: number, replacement: number) {
      const won = origCasCommitted.call(this, index, expected, replacement);
      if (!won || casHit || this !== leaderState || index !== sig) return won;
      casHit = true;
      inTestDequeue = true;
      try {
        dequeued = takeSignal(leaderState, pair.leaderRow.signals.interrupt);
        claimOutcome(pair.leaderRow.signals.outcome, { kind: "exited", code: 0 });
        confirmDirectoryProcess(pair.leaderHandle);
        collectDirectoryProcess(pair.leaderHandle);
      } finally {
        inTestDequeue = false;
      }
      return won;
    },
  );
  cleanup.push(() => {
    casSpy.mockRestore();
  });

  const res = deliverLogicalJobControlSignal(
    root,
    pair.groupId,
    [pair.leaderRow, pair.threadRow],
    sig,
  );
  casSpy.mockRestore();
  checkSpy.mockRestore();
  expect(casHit).toBe(true);
  expect(postCasStateChecks).toBe(0);
  expect(dequeued).toBe(sig);
  expect(res.delivered).toBe(true);
  expect(res.handled).toBe(true);
  if (sig === Signal.SIGTSTP) expect(res.pids).toEqual([pair.groupId]);
  expect((controlLoad(pair.threadRow.signals.signalState, sig) & SIGNAL_PENDING) === 0).toBe(true);
  expect(controlLoad(pair.threadRow.signals.interrupt, 0)).toBe(0);
}

function assertPreCasReapRedirects(
  env: ReturnType<typeof makeS2a2OwnerEnv>,
  root: OwnerRoot,
  sig: number,
): void {
  const pair = spawnLeaderAndThread(env, root);
  const leaderState = pair.leaderRow.signals.signalState as TaggedCells;
  controlStore(leaderState, sig, SignalDisposition.HANDLE);
  controlStore(pair.threadRow.signals.signalState, sig, SignalDisposition.HANDLE);
  if (sig === Signal.SIGCONT) {
    deliverLogicalJobControlSignal(
      root,
      pair.groupId,
      [pair.leaderRow, pair.threadRow],
      Signal.SIGSTOP,
    );
    expect(isLogicalProcessStopped(root, pair.groupId)).toBe(true);
  }

  // Pause strictly AFTER compareExchangeCommitted's header pre-check succeeds and BEFORE its raw
  // atomicsCompareExchange runs, then exit + confirm + reap the leader without dequeuing.
  const origCasCommitted = TaggedCells.prototype.compareExchangeCommitted;
  const origCheck = TaggedCells.prototype.check;
  let inTargetCas = false;
  let reapedAfterPreCheck = false;
  const casSpy = spyOn(TaggedCells.prototype, "compareExchangeCommitted").mockImplementation(
    function (this: TaggedCells, index: number, expected: number, replacement: number) {
      if (this !== leaderState || index !== sig) {
        return origCasCommitted.call(this, index, expected, replacement);
      }
      inTargetCas = true;
      try {
        return origCasCommitted.call(this, index, expected, replacement);
      } finally {
        inTargetCas = false;
      }
    },
  );
  const checkSpy = spyOn(TaggedCells.prototype, "check").mockImplementation(function (
    this: TaggedCells,
  ) {
    origCheck.call(this);
    if (!inTargetCas || reapedAfterPreCheck || this !== leaderState) return;
    reapedAfterPreCheck = true;
    claimOutcome(pair.leaderRow.signals.outcome, { kind: "exited", code: 0 });
    confirmDirectoryProcess(pair.leaderHandle);
    collectDirectoryProcess(pair.leaderHandle);
  });
  cleanup.push(() => {
    checkSpy.mockRestore();
    casSpy.mockRestore();
  });

  const res = deliverLogicalJobControlSignal(
    root,
    pair.groupId,
    [pair.leaderRow, pair.threadRow],
    sig,
  );
  checkSpy.mockRestore();
  casSpy.mockRestore();
  expect(reapedAfterPreCheck).toBe(true);
  expect(res.delivered).toBe(true);
  expect(res.handled).toBe(true);
  if (sig === Signal.SIGTSTP) expect(res.pids).toEqual([pair.threadPid]);
  expect(isLogicalProcessStopped(root, pair.groupId)).toBe(false);
  expect(controlLoad(pair.threadRow.signals.jobStop!, 0)).toBe(0);
  expect((controlLoad(pair.threadRow.signals.signalState, sig) & SIGNAL_PENDING) !== 0).toBe(true);
  expect(controlLoad(pair.threadRow.signals.interrupt, 0)).toBe(sig);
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

function spawnStopWorker<T>(
  req: SignalStopWorkerRequest,
  transfer: Transferable[] = [],
): {
  readonly worker: Worker;
  readonly result: Promise<T>;
} {
  const worker = new Worker(new URL("./fixtures/signal-stop-worker.ts", import.meta.url).href);
  cleanup.push(() => {
    worker.terminate();
  });
  const result = new Promise<T>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<T>) => {
      if (data && typeof data === "object" && "event" in data && data.event === "error") {
        reject(new Error(String((data as { message?: string }).message ?? "worker error")));
        return;
      }
      resolve(data);
    };
    worker.onerror = (event) => reject(event.error ?? new Error(event.message));
  });
  worker.postMessage(req, transfer);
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
        (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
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
          (if (call $waitid (i32.const 1) (local.get $child) (i32.const 3) (i32.const 300)) (then (call $fail (i32.const 12))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 5)) (then (call $fail (i32.const 13))))
          (if (i32.ne (i32.load (i32.const 308)) (i32.const 20)) (then (call $fail (i32.const 14))))

          ;; Continue successor; successor stays blocked on pipe fd 0 until we claim WCONTINUED!
          (if (call $kill (local.get $child) (i32.const 18)) (then (call $fail (i32.const 15))))
          (i32.store (i32.const 200) (i32.const 9))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 16))))
          (if (call $waitid (i32.const 1) (local.get $child) (i32.const 9) (i32.const 300)) (then (call $fail (i32.const 17))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 6)) (then (call $fail (i32.const 18))))

          ;; Release barrier byte "G" so successor exits 42 cleanly after WCONTINUED was claimed.
          (i32.store (i32.const 0) (i32.const 16))
          (i32.store (i32.const 4) (i32.const 1))
          (if (call $fd_write (i32.const 11) (i32.const 0) (i32.const 1) (i32.const 8)) (then (call $fail (i32.const 23))))
          (i32.store (i32.const 200) (i32.const 2))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 19))))
          (if (call $waitid (i32.const 1) (local.get $child) (i32.const 5) (i32.const 300)) (then (call $fail (i32.const 20))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 1)) (then (call $fail (i32.const 21))))
          (if (i32.ne (i32.load (i32.const 308)) (i32.const 42)) (then (call $fail (i32.const 22))))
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

describe("P1 #2 & R2 P1 #1: Phase 1 fork-child TTY isolation, real WorkerForkController/WorkerProcessClient parked stop, and positive PARKED witness", () => {
  test("real Wasm fork_begin + WorkerProcessClient.ttyTransport() parked fd_read acknowledges physical-parent SIGSTOP through WUNTRACED and isolates parent-only SIGCONT", async () => {
    const { env, root } = mountRegressionOwner(8);

    const hostCaller = {
      imageKey: 0,
      holder: 0,
      pid: 0,
      logicalPid: 0,
      pgid: 0,
      sid: 0,
      uid: 0,
      gid: 0,
    };
    const master = root.ttys.openPtmx(hostCaller, 0);
    root.ttys.ioctl(hostCaller, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0));
    const gotTermios = root.ttys.ioctl(
      hostCaller,
      master.endpointId,
      TtyIoctl.TCGETS,
      0,
      new Uint8Array(0),
    );
    const rawTermios = new Uint8Array(TERMIOS_BYTES);
    const decoded = decodeTermios(
      gotTermios.kind === "done" && gotTermios.payload
        ? gotTermios.payload
        : new Uint8Array(TERMIOS_BYTES),
    );
    encodeTermios({ ...decoded, lflag: decoded.lflag & ~TermiosLFlag.ICANON }, rawTermios);
    expect(root.ttys.ioctl(hostCaller, master.endpointId, TtyIoctl.TCSETS, 0, rawTermios)).toEqual({
      kind: "done",
      result: 0,
    });
    const writeMaster = (text: string) => {
      const res = root.ttys.write(
        hostCaller,
        master.endpointId,
        new TextEncoder().encode(text),
        true,
      );
      expect(res).toEqual({ kind: "done", result: text.length });
    };

    const guestWat = `
      (module
        (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "fork_begin" (func $fork_begin (result i32)))
        (import "runtime_proc" "fork_exit" (func $fork_exit (param i32) (result i32)))
        (import "runtime_proc" "fork_restore" (func $fork_restore (result i32)))
        (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 16) "pts")
        (func $fail (param $code i32)
          (call $proc_exit (local.get $code))
        )
        (func (export "_start")
          (local $fd i32)
          (local $err i32)
          (local $n i32)
          ;; Open /pts slave via production createWorkerTtyDeviceOpener -> WorkerProcessClient.ttyTransport().
          (if (call $path_open (i32.const 3) (i32.const 0) (i32.const 16) (i32.const 3) (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 32))
            (then (call $fail (i32.const 10))))
          (local.set $fd (i32.load (i32.const 32)))

          ;; Round 1: real fork child parked in fd_read -> physical-parent SIGSTOP -> WUNTRACED ->
          ;; parent-only SIGCONT handler + "hi" -> must read "hi" with ZERO false EINTR!
          (if (call $fork_begin) (then (call $fail (i32.const 11))))
          (i32.store (i32.const 64) (i32.const 128))
          (i32.store (i32.const 68) (i32.const 16))
          (local.set $err (call $fd_read (local.get $fd) (i32.const 64) (i32.const 1) (i32.const 72)))
          (if (local.get $err) (then (call $fail (i32.const 12))))
          (local.set $n (i32.load (i32.const 72)))
          (if (i32.ne (local.get $n) (i32.const 2)) (then (call $fail (i32.const 13))))
          (if (i32.ne (i32.load8_u (i32.const 128)) (i32.const 104)) (then (call $fail (i32.const 14))))
          (if (i32.ne (i32.load8_u (i32.const 129)) (i32.const 105)) (then (call $fail (i32.const 15))))
          (if (i32.ne (call $fork_exit (i32.const 0)) (i32.const 1)) (then (call $fail (i32.const 16))))
          (if (i32.le_s (call $fork_restore) (i32.const 0)) (then (call $fail (i32.const 17))))

          ;; Round 2: real fork child parked in fd_read -> bare SIGCONT with parent-only handler ->
          ;; must stay parked and read "ok" with ZERO false EINTR!
          (if (call $fork_begin) (then (call $fail (i32.const 18))))
          (i32.store (i32.const 64) (i32.const 128))
          (i32.store (i32.const 68) (i32.const 16))
          (local.set $err (call $fd_read (local.get $fd) (i32.const 64) (i32.const 1) (i32.const 72)))
          (if (local.get $err) (then (call $fail (i32.const 19))))
          (local.set $n (i32.load (i32.const 72)))
          (if (i32.ne (local.get $n) (i32.const 2)) (then (call $fail (i32.const 20))))
          (if (i32.ne (i32.load8_u (i32.const 128)) (i32.const 111)) (then (call $fail (i32.const 21))))
          (if (i32.ne (i32.load8_u (i32.const 129)) (i32.const 107)) (then (call $fail (i32.const 22))))
          (if (i32.ne (call $fork_exit (i32.const 0)) (i32.const 1)) (then (call $fail (i32.const 23))))
          (if (i32.le_s (call $fork_restore) (i32.const 0)) (then (call $fail (i32.const 24))))

          ;; Round 3: restored parent sees its own pending SIGCONT (18), then enters non-fork fd_read ->
          ;; SIGSTOP -> WUNTRACED -> "ok!\\n" buffered -> caught SIGCONT -> EINTR (27), then next read gets "ok!\\n"!
          (if (i32.ne (call $signal (i32.const 0) (i32.const 0)) (i32.const 18)) (then (call $fail (i32.const 25))))
          (i32.store (i32.const 64) (i32.const 128))
          (i32.store (i32.const 68) (i32.const 16))
          (local.set $err (call $fd_read (local.get $fd) (i32.const 64) (i32.const 1) (i32.const 72)))
          (if (i32.ne (local.get $err) (i32.const 27)) (then (call $fail (i32.const 26))))
          (if (i32.ne (call $signal (i32.const 0) (i32.const 0)) (i32.const 18)) (then (call $fail (i32.const 27))))

          (i32.store (i32.const 64) (i32.const 128))
          (i32.store (i32.const 68) (i32.const 16))
          (local.set $err (call $fd_read (local.get $fd) (i32.const 64) (i32.const 1) (i32.const 72)))
          (if (local.get $err) (then (call $fail (i32.const 28))))
          (if (i32.ne (i32.load (i32.const 72)) (i32.const 4)) (then (call $fail (i32.const 29))))
          (if (i32.ne (i32.load8_u (i32.const 128)) (i32.const 111)) (then (call $fail (i32.const 30))))
          (if (i32.ne (i32.load8_u (i32.const 129)) (i32.const 107)) (then (call $fail (i32.const 31))))
          (if (i32.ne (i32.load8_u (i32.const 130)) (i32.const 33)) (then (call $fail (i32.const 32))))
          (if (i32.ne (i32.load8_u (i32.const 131)) (i32.const 10)) (then (call $fail (i32.const 33))))
          (call $proc_exit (i32.const 0))
        )
      )
    `;
    const guestModule = new WebAssembly.Module(await compileWat("fork-tty-parked.wat", guestWat));
    const runtimeProcess = standaloneRuntimeProcess(env.root);
    runtimeProcess.data = {
      ...(runtimeProcess.data as Record<string, unknown>),
      ttyTable: { buffer: root.ttyTable },
    };
    const attachments = new MessageChannel();
    cleanup.push(() => {
      attachments.port1.close();
      attachments.port2.close();
    });
    const parentRow = directoryState(env.image.handle);
    const laneState = new Int32Array(env.area.lane);
    const ownerImageKey = 2;

    const run = spawnStopWorker<{ event: string; messages: RuntimeWorkerMessage[] }>(
      {
        mode: "bootstrap-entry",
        request: {
          module: guestModule,
          args: ["fork-tty"],
          env: {},
          runtimeProcess,
          processOwner: {
            lane: env.area.lane,
            body: env.area.body,
            doorbell: env.doorbell,
            fault: new SharedArrayBuffer(4),
            attachments: attachments.port2,
          },
        },
        ttySlave: { slot: master.slot, generation: master.generation },
      },
      [attachments.port2],
    );
    const earlyFinish = run.result.then((r) => {
      throw new Error(`guest exited before expected barrier: ${JSON.stringify(r)}`);
    });
    earlyFinish.catch(() => {});

    const waitParked = () =>
      Promise.race([
        waitUntil(
          () =>
            root.ttys.parkedImageKeysForLogical(env.root.pid).includes(ownerImageKey) &&
            (Atomics.load(laneState, 0) & 0xff) === 5,
        ),
        earlyFinish,
      ]);

    // Round 1: wait for positive PARKED witness inside fork child fd_read -> send physical-parent SIGSTOP!
    await waitParked();
    deliverLogicalJobControlSignal(root, env.root.pid, [parentRow], Signal.SIGSTOP);
    await Promise.race([waitUntil(() => hasWaitStopEvent(parentRow.signals.outcome)), earlyFinish]);
    expect(hasCompletedLogicalStop(root, env.root.pid)).toBe(true);
    // Install parent-only SIGCONT handler, buffer "hi", and continue -> child reads "hi" without EINTR!
    controlStore(parentRow.signals.signalState, Signal.SIGCONT, SignalDisposition.HANDLE);
    writeMaster("hi");
    deliverLogicalJobControlSignal(root, env.root.pid, [parentRow], Signal.SIGCONT);

    // Round 2: child exits/restores cleanly, forks a second child, and parks in fd_read -> bare SIGCONT!
    await waitParked();
    deliverLogicalJobControlSignal(root, env.root.pid, [parentRow], Signal.SIGCONT);
    await Bun.sleep(15);
    expect(root.ttys.parkedImageKeysForLogical(env.root.pid)).toContain(ownerImageKey);
    writeMaster("ok");

    // Round 3: restored parent drains its own SIGCONT, parks in non-fork fd_read -> SIGSTOP -> WUNTRACED ->
    // buffer "ok!\n" -> caught SIGCONT -> EINTR without consuming bytes -> next read gets "ok!\n"!
    await waitParked();
    deliverLogicalJobControlSignal(root, env.root.pid, [parentRow], Signal.SIGSTOP);
    await Promise.race([waitUntil(() => hasWaitStopEvent(parentRow.signals.outcome)), earlyFinish]);
    writeMaster("ok!\n");
    deliverLogicalJobControlSignal(root, env.root.pid, [parentRow], Signal.SIGCONT);

    const completed = await run.result;
    expect(completed.messages.some((m) => m.type === "exit" && m.code === 0)).toBe(true);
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
        channel: {
          lane: env.area.lane,
          body: env.area.body,
          doorbell: env.doorbell,
          fault: new SharedArrayBuffer(4),
          attachments: { postMessage() {} },
        },
        signalClaim: SignalClaim.MAIN,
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
      isCallerInterrupted?: (caller: import("../proc/tty/caller.js").TtyCaller) => boolean;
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
        holder: env.image.key,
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

  test("R3 P1 #1: reaping wait-event anchor AFTER capture completes SIGCONT/cancel for live sibling and remaining group members", () => {
    const env = makeS2a2OwnerEnv({ capacity: 12 });
    const root = env.image.root;
    const job = directoryState(env.root).job;
    const leaderPid = env.root.pid;
    const groupId = env.identities.pid();

    const aHandle = reserveDirectorySpawn(
      env.root,
      groupId,
      job,
      leaderPid,
      undefined,
      false,
      "independent",
      "process",
      { pgid: groupId, sid: leaderPid },
    );
    const aRow = directoryState(aHandle);
    addLogicalMember(root, groupId, aHandle.slot, groupId, 1, aRow);

    const tPid = env.identities.pid();
    const tHandle = reserveDirectorySpawn(
      aHandle,
      tPid,
      job,
      leaderPid,
      undefined,
      false,
      "independent",
      "thread",
      { pgid: groupId, sid: leaderPid },
    );
    const tRow = directoryState(tHandle);
    addLogicalMember(root, groupId, tHandle.slot, tPid, 1, tRow);

    const bPid = env.identities.pid();
    const bHandle = reserveDirectorySpawn(
      env.root,
      bPid,
      job,
      leaderPid,
      undefined,
      false,
      "independent",
      "process",
      { pgid: groupId, sid: leaderPid },
    );
    const bRow = directoryState(bHandle);
    addLogicalMember(root, bPid, bHandle.slot, bPid, 1, bRow);

    deliverLogicalJobControlSignal(root, groupId, [aRow, tRow], Signal.SIGSTOP);
    controlStore(aRow.signals.jobStopAck!, 0, jobStopToken(controlLoad(aRow.signals.jobStop!, 0)));
    controlStore(tRow.signals.jobStopAck!, 0, jobStopToken(controlLoad(tRow.signals.jobStop!, 0)));
    deliverLogicalJobControlSignal(root, bPid, [bRow], Signal.SIGSTOP);
    controlStore(bRow.signals.jobStopAck!, 0, jobStopToken(controlLoad(bRow.signals.jobStop!, 0)));
    reconcilePendingLogicalStops(root);
    expect(hasCompletedLogicalStop(root, groupId)).toBe(true);
    expect(hasCompletedLogicalStop(root, bPid)).toBe(true);

    claimOutcome(aRow.signals.outcome, { kind: "exited", code: 0 });
    confirmDirectoryProcess(aHandle);

    const origCheck = OutcomeCell.prototype.check;
    const origOnContinued = root.ttys.onProcessContinued.bind(root.ttys);
    const continuedLogicals: number[] = [];
    const ttyContinueSpy = spyOn(root.ttys, "onProcessContinued").mockImplementation(
      (logicalPid, interrupted) => {
        continuedLogicals.push(logicalPid);
        return origOnContinued(logicalPid, interrupted);
      },
    );
    let reapedOnAnchorAccess = false;
    const checkSpy = spyOn(OutcomeCell.prototype, "check").mockImplementation(function (
      this: OutcomeCell,
    ) {
      if (
        !reapedOnAnchorAccess &&
        this.buffer === aRow.signals.outcome.buffer &&
        this.byteOffset === aRow.signals.outcome.byteOffset &&
        !isLogicalProcessStopped(root, groupId) &&
        isLogicalProcessStopped(root, bPid)
      ) {
        reapedOnAnchorAccess = true;
        collectDirectoryProcess(aHandle);
      }
      return origCheck.call(this);
    });
    cleanup.push(() => {
      checkSpy.mockRestore();
      ttyContinueSpy.mockRestore();
    });

    const dirWake = new Int32Array(root.directory, 4, 1);
    const wakeBefore = Atomics.load(dirWake, 0);
    const contRes = deliverTtyGroupSignal(root, leaderPid, groupId, Signal.SIGCONT);
    checkSpy.mockRestore();

    expect(reapedOnAnchorAccess).toBe(true);
    expect(contRes.delivered).toBe(true);
    expect(isLogicalProcessStopped(root, groupId)).toBe(false);
    expect(isLogicalProcessStopped(root, bPid)).toBe(false);
    expect(continuedLogicals).toEqual([groupId, bPid]);
    expect(controlLoad(tRow.signals.jobStop!, 0)).toBe(0);
    expect(controlLoad(bRow.signals.jobStop!, 0)).toBe(0);
    expect(Atomics.load(dirWake, 0)).toBeGreaterThan(wakeBefore);

    // Incomplete-stop cancellation also tolerates a post-capture collected anchor cleanly.
    const cPid = env.identities.pid();
    const cHandle = reserveDirectorySpawn(
      env.root,
      cPid,
      job,
      leaderPid,
      undefined,
      false,
      "independent",
      "process",
      { pgid: cPid, sid: leaderPid },
    );
    const cRow = directoryState(cHandle);
    addLogicalMember(root, cPid, cHandle.slot, cPid, 1, cRow);
    deliverLogicalJobControlSignal(root, cPid, [cRow], Signal.SIGTSTP);
    claimOutcome(cRow.signals.outcome, { kind: "exited", code: 0 });
    confirmDirectoryProcess(cHandle);
    let reapedCancel = false;
    const cancelSpy = spyOn(OutcomeCell.prototype, "check").mockImplementation(function (
      this: OutcomeCell,
    ) {
      if (
        !reapedCancel &&
        this.buffer === cRow.signals.outcome.buffer &&
        this.byteOffset === cRow.signals.outcome.byteOffset &&
        !isLogicalProcessStopped(root, cPid)
      ) {
        reapedCancel = true;
        collectDirectoryProcess(cHandle);
      }
      return origCheck.call(this);
    });
    cleanup.push(() => {
      cancelSpy.mockRestore();
    });
    cancelIncompleteCatchableStop(root, cPid);
    cancelSpy.mockRestore();
    ttyContinueSpy.mockRestore();
    expect(reapedCancel).toBe(true);
    expect(isLogicalProcessStopped(root, cPid)).toBe(false);
    expect(continuedLogicals).toEqual([groupId, bPid, cPid]);
  });

  test("reaping the selected leader row during safePublishSignal falls through to a surviving live sibling for catchable SIGTSTP and non-waiter SIGCONT", () => {
    const { env, root } = mountRegressionOwner(10);

    // 1. Catchable SIGTSTP: leader is live at selection time, collected inside safePublishSignal,
    // and delivery falls through to surviving live typed-thread sibling so the logical process stops.
    const stopPair = spawnLeaderAndThread(env, root);
    const stopSpy = spyOnceOnSignalLoad(
      stopPair.leaderRow.signals.signalState as TaggedCells,
      Signal.SIGTSTP,
      () => {
        claimOutcome(stopPair.leaderRow.signals.outcome, { kind: "exited", code: 0 });
        confirmDirectoryProcess(stopPair.leaderHandle);
        collectDirectoryProcess(stopPair.leaderHandle);
      },
    );

    const stopRes = deliverLogicalJobControlSignal(
      root,
      stopPair.groupId,
      [stopPair.leaderRow, stopPair.threadRow],
      Signal.SIGTSTP,
    );
    stopSpy.restore();
    expect(stopSpy.fired).toBe(true);
    expect(stopRes.delivered).toBe(true);
    expect(stopRes.stopped).toBe(true);
    expect(isLogicalProcessStopped(root, stopPair.groupId)).toBe(true);
    expect(controlLoad(stopPair.threadRow.signals.jobStop!, 0) & 0x7f).toBe(Signal.SIGTSTP);

    // 2. Non-waiter SIGCONT: leader is live at selection time, collected inside safePublishSignal,
    // and caught SIGCONT falls through to surviving live typed-thread sibling (pending + interrupt).
    const contPair = spawnLeaderAndThread(env, root);

    controlStore(contPair.leaderRow.signals.signalState, Signal.SIGCONT, SignalDisposition.HANDLE);
    controlStore(contPair.threadRow.signals.signalState, Signal.SIGCONT, SignalDisposition.HANDLE);
    deliverLogicalJobControlSignal(
      root,
      contPair.groupId,
      [contPair.leaderRow, contPair.threadRow],
      Signal.SIGSTOP,
    );
    expect(isLogicalProcessStopped(root, contPair.groupId)).toBe(true);

    const contSpy = spyOnceOnSignalLoad(
      contPair.leaderRow.signals.signalState as TaggedCells,
      Signal.SIGCONT,
      () => {
        claimOutcome(contPair.leaderRow.signals.outcome, { kind: "exited", code: 0 });
        confirmDirectoryProcess(contPair.leaderHandle);
        collectDirectoryProcess(contPair.leaderHandle);
      },
    );

    const contRes = deliverLogicalJobControlSignal(
      root,
      contPair.groupId,
      [contPair.leaderRow, contPair.threadRow],
      Signal.SIGCONT,
    );
    contSpy.restore();
    expect(contSpy.fired).toBe(true);
    expect(contRes.delivered).toBe(true);
    expect(contRes.handled).toBe(true);
    expect(isLogicalProcessStopped(root, contPair.groupId)).toBe(false);
    expect(controlLoad(contPair.threadRow.signals.jobStop!, 0)).toBe(0);
    expect(
      (controlLoad(contPair.threadRow.signals.signalState, Signal.SIGCONT) & SIGNAL_PENDING) !== 0,
    ).toBe(true);
    expect(controlLoad(contPair.threadRow.signals.interrupt, 0)).toBe(Signal.SIGCONT);
  });

  test("terminal but unreaped leader: exit before publish or without dequeue redirects cleanly, while dequeue+exit (with or without reap) never double-delivers", () => {
    const { env, root } = mountRegressionOwner(32);

    // 1. Caught SIGTSTP — exit BEFORE publish (while candidateRows checks sibling): dead leader
    // absorbs nothing and surviving sibling receives pending + interrupt.
    const preStop = spawnLeaderAndThread(env, root);
    controlStore(preStop.leaderRow.signals.signalState, Signal.SIGTSTP, SignalDisposition.HANDLE);
    controlStore(preStop.threadRow.signals.signalState, Signal.SIGTSTP, SignalDisposition.HANDLE);
    const preStopSpy = spyOnceOnOutcomeCheck(
      preStop.threadRow.signals.outcome,
      () => true,
      () => claimOutcome(preStop.leaderRow.signals.outcome, { kind: "exited", code: 0 }),
    );
    const preStopRes = deliverLogicalJobControlSignal(
      root,
      preStop.groupId,
      [preStop.leaderRow, preStop.threadRow],
      Signal.SIGTSTP,
    );
    preStopSpy.restore();
    expect(preStopSpy.fired).toBe(true);
    expect(preStopRes.delivered).toBe(true);
    expect(preStopRes.handled).toBe(true);
    expect(preStopRes.pids).toEqual([preStop.threadPid]);
    expect(
      (controlLoad(preStop.leaderRow.signals.signalState, Signal.SIGTSTP) & SIGNAL_PENDING) === 0,
    ).toBe(true);
    expect(controlLoad(preStop.leaderRow.signals.interrupt, 0)).toBe(0);
    expect(
      (controlLoad(preStop.threadRow.signals.signalState, Signal.SIGTSTP) & SIGNAL_PENDING) !== 0,
    ).toBe(true);
    expect(controlLoad(preStop.threadRow.signals.interrupt, 0)).toBe(Signal.SIGTSTP);

    // 2. Caught non-waiter SIGCONT — exit BEFORE publish: dead leader absorbs nothing and sibling
    // receives caught SIGCONT pending + interrupt.
    const preCont = spawnLeaderAndThread(env, root);
    controlStore(preCont.leaderRow.signals.signalState, Signal.SIGCONT, SignalDisposition.HANDLE);
    controlStore(preCont.threadRow.signals.signalState, Signal.SIGCONT, SignalDisposition.HANDLE);
    deliverLogicalJobControlSignal(
      root,
      preCont.groupId,
      [preCont.leaderRow, preCont.threadRow],
      Signal.SIGSTOP,
    );
    const preContSpy = spyOnceOnOutcomeCheck(
      preCont.threadRow.signals.outcome,
      () => true,
      () => claimOutcome(preCont.leaderRow.signals.outcome, { kind: "exited", code: 0 }),
    );
    const preContRes = deliverLogicalJobControlSignal(
      root,
      preCont.groupId,
      [preCont.leaderRow, preCont.threadRow],
      Signal.SIGCONT,
    );
    preContSpy.restore();
    expect(preContSpy.fired).toBe(true);
    expect(preContRes.delivered).toBe(true);
    expect(preContRes.handled).toBe(true);
    expect(isLogicalProcessStopped(root, preCont.groupId)).toBe(false);
    expect(controlLoad(preCont.threadRow.signals.jobStop!, 0)).toBe(0);
    expect(
      (controlLoad(preCont.leaderRow.signals.signalState, Signal.SIGCONT) & SIGNAL_PENDING) === 0,
    ).toBe(true);
    expect(controlLoad(preCont.leaderRow.signals.interrupt, 0)).toBe(0);
    expect(
      (controlLoad(preCont.threadRow.signals.signalState, Signal.SIGCONT) & SIGNAL_PENDING) !== 0,
    ).toBe(true);
    expect(controlLoad(preCont.threadRow.signals.interrupt, 0)).toBe(Signal.SIGCONT);

    // 3 & 4. Leader DEQUEUES via takeSignal and EXITS (both retained and reaped!) between
    // publishSignal and post-publication revalidation: MUST NOT double-deliver to surviving sibling!
    assertDequeueExitNoDoubleDelivery(env, root, Signal.SIGTSTP, false);
    assertDequeueExitNoDoubleDelivery(env, root, Signal.SIGCONT, false);
    assertDequeueExitNoDoubleDelivery(env, root, Signal.SIGTSTP, true);
    assertDequeueExitNoDoubleDelivery(env, root, Signal.SIGCONT, true);

    // 5 & 6. Leader EXITS WITHOUT dequeuing between publishSignal and revalidation (both SIGTSTP
    // and stopped non-waiter SIGCONT): atomic withdrawal clears leader pending+interrupt and
    // redirects cleanly to surviving sibling (and resumes the stopped sibling on SIGCONT).
    assertExitWithoutDequeueRedirects(env, root, Signal.SIGTSTP);
    assertExitWithoutDequeueRedirects(env, root, Signal.SIGCONT);

    // 7 & 8. Leader DEQUEUES, EXITS, and is REAPED immediately after the publish CAS commits
    // (before publishSignal returns, with zero trailing post-CAS check() on leaderState):
    // MUST NOT redirect or double-deliver to surviving sibling!
    assertCasCommitDequeueReapNoDoubleDelivery(env, root, Signal.SIGTSTP);
    assertCasCommitDequeueReapNoDoubleDelivery(env, root, Signal.SIGCONT);

    // 9 & 10. Leader EXITS, CONFIRMS, and is REAPED without dequeuing strictly AFTER the CAS
    // header pre-check succeeds and BEFORE the raw atomicsCompareExchange runs: SIGNAL_SEALED
    // fails the CAS so delivery redirects cleanly to the surviving sibling!
    assertPreCasReapRedirects(env, root, Signal.SIGTSTP);
    assertPreCasReapRedirects(env, root, Signal.SIGCONT);
  });

  test("P1 #5: controlling terminal survives leader exit in both notice orders and leader retire-image, then emits exactly one SIGHUP and one SIGCONT on last-member retirement", async () => {
    for (const order of ["leader-then-process", "process-then-leader"] as const) {
      const { env, service, root, sendFrame } = mountRegressionOwner(12);
      const job = directoryState(env.root).job;

      const hostCaller = {
        imageKey: 0,
        holder: 0,
        pid: 0,
        logicalPid: 0,
        pgid: 0,
        sid: 0,
        uid: 0,
        gid: 0,
      };
      const master = root.ttys.openPtmx(hostCaller, 0);
      root.ttys.ioctl(hostCaller, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0));
      root.ttys.openSlaveBySlot(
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
        master.slot,
        master.generation,
        0,
      );
      expect(root.ttys.attachedSessionIds()).toContain(env.root.pid);
      void sendFrame;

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
      const threadLaneArea = allocateOwnerRequestArea();
      service.handle({
        type: "image",
        root: 1,
        key: 50,
        directory: env.root.directory,
        slot: tHandle.slot,
        pid: threadPid,
        generation: 1,
        contextKey: threadPid,
        caller: { contextKey: threadPid, uid: 0, gid: 0, umask: 0o022 },
        lane: threadLaneArea.lane,
        body: threadLaneArea.body,
      });

      let hupCount = 0;
      let contCount = 0;
      const origSignalGroup = Reflect.get(root.ttys, "host").signalGroup;
      Reflect.get(root.ttys, "host").signalGroup = (
        sid: number,
        pgid: number,
        sig: number,
        caller?: import("../proc/tty/caller.js").TtyCaller,
      ) => {
        if (sig === Signal.SIGHUP) hupCount++;
        if (sig === Signal.SIGCONT) contCount++;
        return origSignalGroup(sid, pgid, sig, caller);
      };

      const leaderRow = directoryState(env.root);
      claimOutcome(leaderRow.signals.outcome, { kind: "exited", code: 0 });
      if (order === "leader-then-process") {
        service.handle({ type: "tty-session-leader-exit", root: 1, sessionId: env.root.pid });
        service.handle({ type: "tty-process-exit", root: 1, logicalPid: env.root.pid });
      } else {
        service.handle({ type: "tty-process-exit", root: 1, logicalPid: env.root.pid });
        service.handle({ type: "tty-session-leader-exit", root: 1, sessionId: env.root.pid });
      }
      service.handle({ type: "retire-image", key: 2 });
      expect(root.ttys.attachedSessionIds()).toContain(env.root.pid);
      expect(hupCount).toBe(0);
      expect(contCount).toBe(0);

      claimOutcome(tRow.signals.outcome, { kind: "exited", code: 0 });
      service.handle({ type: "retire-image", key: 50 });
      expect(root.ttys.attachedSessionIds()).not.toContain(env.root.pid);
      expect(hupCount).toBe(1);
      expect(contCount).toBe(1);

      service.handle({ type: "tty-session-leader-exit", root: 1, sessionId: env.root.pid });
      expect(hupCount).toBe(1);
      expect(contCount).toBe(1);
    }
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

  test("confirmed zombie with pending caught SIGTSTP stays sealed and cannot stop a surviving sibling restoring SIG_DFL", () => {
    const env = makeS2a2OwnerEnv({ capacity: 10 });
    const root = env.image.root;
    const pair = spawnLeaderAndThread(env, root);

    controlStore(pair.leaderRow.signals.signalState, Signal.SIGTSTP, SignalDisposition.HANDLE);
    controlStore(pair.threadRow.signals.signalState, Signal.SIGTSTP, SignalDisposition.HANDLE);
    expect(publishSignal(pair.leaderRow.signals.signalState, Signal.SIGTSTP)).toBe("handled");

    // Leader exits and is confirmed WITHOUT reaping, leaving HANDLE | SIGNAL_PENDING | SIGNAL_SEALED.
    claimOutcome(pair.leaderRow.signals.outcome, { kind: "exited", code: 0 });
    confirmDirectoryProcess(pair.leaderHandle);
    const sealedBefore = controlLoad(pair.leaderRow.signals.signalState, Signal.SIGTSTP);
    expect((sealedBefore & SIGNAL_SEALED) !== 0).toBe(true);
    expect((sealedBefore & SIGNAL_PENDING) !== 0).toBe(true);

    // Direct mirrorSignalDisposition on the confirmed zombie must preserve SIGNAL_SEALED and never claim stop.
    expect(
      mirrorSignalDisposition(
        pair.leaderRow.signals.signalState,
        Signal.SIGTSTP,
        SignalDisposition.DEFAULT,
        pair.leaderRow.signals.interrupt,
      ),
    ).toBe("none");
    expect(controlLoad(pair.leaderRow.signals.signalState, Signal.SIGTSTP)).toBe(sealedBefore);

    // Surviving sibling restoring SIG_DFL through serveGuestSignalDisposition must stay runnable and leave the zombie sealed.
    const siblingImage = { ...env.image, key: 4, handle: pair.threadHandle };
    const dispRes = serveGuestSignalDisposition(
      siblingImage,
      Signal.SIGTSTP,
      SignalDisposition.DEFAULT,
    );
    expect(dispRes).toEqual({ result: 0, fatalPids: [], fatalSignal: 0 });
    expect(controlLoad(pair.leaderRow.signals.signalState, Signal.SIGTSTP)).toBe(sealedBefore);
    expect(isLogicalProcessStopped(root, pair.groupId)).toBe(false);
    expect(controlLoad(pair.threadRow.signals.jobStop!, 0)).toBe(0);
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
      contextKey: childPid,
      caller: { contextKey: childPid, uid: 0, gid: 0, umask: 0o022 },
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
        waitid: () => null,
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
