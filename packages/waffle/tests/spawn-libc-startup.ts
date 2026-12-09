import assert from "node:assert/strict";
import { Wasi } from "../core/wasi.ts";
import { installLibcProfile } from "../core/wasi/libc-profile.ts";
import { ExecutableFormatError } from "../proc/start-failure.ts";
import { createRuntime } from "../runtime.ts";
import { TestVfs as MemFS } from "./vfs-test-fs.ts";

interface ScriptedProcHooks {
  spawn(json: string): number;
  startStatus?(pid: number): number;
  releaseStartStatus?(pid: number): number;
  wait?(pid: number, writeResult: (kind: number, code: number) => void): number;
  poll?(subKind: number, subId: number): number;
  execAccess?(path: string, cwd: string): number;
  pendingSignals?: number[];
}

function runScriptedStartupObs(
  module: WebAssembly.Module,
  mode: string,
  hooks: ScriptedProcHooks,
): { readonly stdout: string; readonly stderr: string; readonly code: number } {
  const fs = new MemFS();
  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  const memoryRef: { current?: WebAssembly.Memory; dispatch?: () => number } = {};
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const dispositions = new Map<number, number>();
  const pending = hooks.pendingSignals ?? [];
  const dispatchPending = () => {
    const fn = memoryRef.dispatch;
    if (!fn) return;
    while (pending.length > 0) {
      if ((fn() & 1) === 0) break;
    }
  };
  const readStr = (ptr: number, len: number) =>
    dec.decode(new Uint8Array(memoryRef.current!.buffer, ptr >>> 0, len >>> 0));

  const runtimeProc: Record<string, (...args: number[]) => number> = {
    getpid: () => 10,
    process_id: () => 10,
    parent_process_id: () => 1,
    job_of: () => 1,
    cwd: (ptr, cap) => {
      const bytes = enc.encode("/");
      if (cap >>> 0 >= bytes.length)
        new Uint8Array(memoryRef.current!.buffer, ptr >>> 0, bytes.length).set(bytes);
      return bytes.length;
    },
    spawn: (ptr, len) => hooks.spawn(readStr(ptr!, len!)),
    exec: () => -38,
    start_status: (pid) => hooks.startStatus?.(pid!) ?? 0,
    release_start_status: (pid) => hooks.releaseStartStatus?.(pid!) ?? 0,
    waitid: (_idtype, pid, _options, ptr) => {
      const writeResult = (kind: number, code: number) => {
        const view = new DataView(memoryRef.current!.buffer, ptr! >>> 0, 20);
        let siCode = 1;
        if (kind === 1) siCode = 2;
        else if (kind === 3) siCode = 5;
        else if (kind === 4) siCode = 6;
        let siStatus = code;
        if (kind === 2) siStatus = code === 44 ? 127 : 126;
        view.setInt32(0, pid! | 0, true);
        view.setInt32(4, siCode, true);
        view.setInt32(8, siStatus, true);
        view.setInt32(12, 0, true);
        view.setInt32(16, 17, true);
      };
      const rc = hooks.wait?.(pid!, writeResult) ?? -12;
      dispatchPending();
      if (rc === -6) {
        const view = new DataView(memoryRef.current!.buffer, ptr! >>> 0, 20);
        for (let off = 0; off < 20; off += 4) view.setInt32(off, 0, true);
        return 0;
      }
      return rc;
    },
    poll: (subPtr, _count, _timeout, evPtr) => {
      const subView = new DataView(memoryRef.current!.buffer, subPtr! >>> 0, 16);
      const subKind = subView.getUint32(0, true);
      const subId = subView.getUint32(4, true);
      const userdata = subView.getBigUint64(8, true);
      const res = hooks.poll?.(subKind, subId) ?? 1;
      if (res > 0) {
        const evView = new DataView(memoryRef.current!.buffer, evPtr! >>> 0, 16);
        evView.setBigUint64(0, userdata, true);
        evView.setUint32(8, subKind, true);
        evView.setUint32(12, 1, true);
      }
      dispatchPending();
      return res;
    },
    exec_access: (pPtr, pLen, cPtr, cLen) =>
      hooks.execAccess?.(readStr(pPtr!, pLen!), readStr(cPtr!, cLen!)) ?? -52,
    signal: (sig, modeArg) => {
      if (sig === 0 && modeArg === 0) return pending.shift() ?? 0;
      if (sig === 0 && (modeArg === 4 || modeArg === 6 || modeArg === 7)) return 0;
      if (modeArg === 5) return dispositions.get(sig!) ?? 0;
      dispositions.set(sig!, modeArg!);
      return 0;
    },
    signal_mask: () => 0,
    signal_pending: () => 0,
    claim_signal: (infoPtr) => {
      const sig = pending.shift() ?? 0;
      if (sig === 0) return 0;
      const view = new DataView(memoryRef.current!.buffer, infoPtr! >>> 0, 24);
      for (let off = 0; off < 24; off += 4) view.setInt32(off, 0, true);
      return sig;
    },
    sigsuspend: () => {
      dispatchPending();
      return -27;
    },
    kill: () => 0,
    kill_job: () => 0,
    kill_group: () => 0,
    setsid: () => -38,
    setpgid: () => -38,
    getpgid: () => 1,
    getsid: () => 1,
    probe_process: () => 0,
    pipe: () => -38,
    pipe2: () => -38,
    dup: () => -38,
    fd_dup: () => -38,
    fd_cloexec: () => -38,
    fd_kind: () => -8,
    fd_reopen: () => 38,
    default_signal: () => 0,
    interrupted: () => 0,
    read: () => -38,
    write: () => -38,
    wait_job: () => -38,
    pty_open: () => -38,
    pty_resize: () => -38,
    pty_size: () => -38,
    spawn_error: () => 0,
  };
  const wasi = new Wasi({
    fs,
    args: ["obs", mode],
    env: {},
    preopens: { "/": "/" },
    stdout: (chunk) => stdoutChunks.push(Uint8Array.from(chunk)),
    stderr: (chunk) => stderrChunks.push(Uint8Array.from(chunk)),
    sleep: () => {},
    namespaces: { runtime_proc: runtimeProc },
  });
  installLibcProfile(wasi);
  const instance = new WebAssembly.Instance(module, wasi.imports(module));
  memoryRef.current = instance.exports.memory as WebAssembly.Memory;
  const exportedDispatch = instance.exports.__waffle_signal_dispatch;
  memoryRef.dispatch =
    typeof exportedDispatch === "function" ? (exportedDispatch as () => number) : undefined;
  const code = wasi.start(instance);
  const concat = (parts: Uint8Array[]) => dec.decode(Buffer.concat(parts));
  return { stdout: concat(stdoutChunks), stderr: concat(stderrChunks), code };
}

async function verifyScriptedStartupObservation(module: WebAssembly.Module): Promise<void> {
  // 1. -EAGAIN + handled signal + -EINTR in BOTH CHILD_START and reap_failed_spawn waitid loops.
  const pending1: number[] = [];
  const releasedPids: number[] = [];
  let startStep = 0;
  let waitStep = 0;
  let reaped = false;
  let childStartPolls = 0;
  const run1 = runScriptedStartupObs(module, "start-fail-eintr", {
    pendingSignals: pending1,
    spawn: () => 50,
    startStatus: (pid) => {
      assert.equal(pid, 50);
      startStep++;
      if (startStep <= 2) return -6; // -EAGAIN
      return 45; // positive ENOEXEC START_FAILED
    },
    releaseStartStatus: (pid) => {
      releasedPids.push(pid);
      return 0;
    },
    wait: (pid, writeResult) => {
      assert.equal(pid, 50);
      if (reaped) return -12; // ECHILD
      waitStep++;
      if (waitStep === 1) {
        pending1.push(10); // SIGUSR1 delivered during reap_failed_spawn waitid
        return -27; // -EINTR -> must retry waitid, not abandon reap!
      }
      if (waitStep === 2) return -27; // second -EINTR -> still retries!
      reaped = true;
      writeResult(2, 45);
      return 0;
    },
    poll: (kind, id) => {
      assert.equal(id, 50);
      assert.equal(kind, 6); // RP_POLL_CHILD_START
      childStartPolls++;
      if (childStartPolls === 1) {
        pending1.push(10); // SIGUSR1 delivered during CHILD_START poll
        return 0;
      }
      return -27; // -EINTR
    },
  });
  assert.equal(run1.code, 0, run1.stderr);
  assert.equal(run1.stdout, "start-fail-eintr: rc=45 handled=2\n");
  assert.equal(reaped, true);
  assert.equal(childStartPolls, 2);
  assert.equal(waitStep, 3);
  assert.deepEqual(releasedPids, [50]);

  // 2. -ECANCELED (signal/exit before _start) returns 0 with *pid set and real wait status reapable.
  let cancelStartStep = 0;
  const released2: number[] = [];
  const run2 = runScriptedStartupObs(module, "canceled-before-start", {
    spawn: () => 51,
    startStatus: (pid) => {
      assert.equal(pid, 51);
      cancelStartStep++;
      return cancelStartStep === 1 ? -6 : -11; // -EAGAIN then -ECANCELED
    },
    releaseStartStatus: (pid) => {
      released2.push(pid);
      return 0;
    },
    poll: (kind, id) => {
      assert.equal(kind, 6);
      assert.equal(id, 51);
      return 1;
    },
    wait: (pid, writeResult) => {
      assert.equal(pid, 51);
      writeResult(1, 9); // signaled SIGKILL
      return 0;
    },
  });
  assert.equal(run2.code, 0, run2.stderr);
  assert.equal(run2.stdout, "canceled-before-start: pid=51 sig=9\n");
  assert.deepEqual(released2, [51]);

  // 3. Bare-name posix_spawnp delegates searchPath directly to runtime_proc.spawn, retrying EINTR
  //    during CHILD_START polling and propagating poll/start errors without touching *pid.
  const pending3: number[] = [];
  const spawnpBodies: Record<string, unknown>[] = [];
  const released3: number[] = [];
  let okStartStep = 0;
  let okPollStep = 0;
  const run3 = runScriptedStartupObs(module, "path-access", {
    pendingSignals: pending3,
    spawn: (json) => {
      const parsed = JSON.parse(json) as Record<string, unknown>;
      spawnpBodies.push(parsed);
      return parsed.executable === "eintr_ok" ? 52 : 53;
    },
    releaseStartStatus: (pid) => {
      released3.push(pid);
      return 0;
    },
    startStatus: (pid) => {
      if (pid === 52) {
        okStartStep++;
        return okStartStep <= 2 ? -6 : 0; // -EAGAIN twice then started
      }
      return -6; // pid 53 stays -EAGAIN until poll aborts
    },
    poll: (kind, id) => {
      assert.equal(kind, 6); // RP_POLL_CHILD_START
      if (id === 52) {
        okPollStep++;
        if (okPollStep === 1) {
          pending3.push(10); // SIGUSR1 handled during CHILD_START poll
          return 0;
        }
        return -27; // -EINTR retries start_status
      }
      return -29; // -EIO aborts poll
    },
  });
  assert.equal(run3.code, 0, run3.stderr);
  assert.equal(run3.stdout, "path-access: ok=0 abort=29 handled=1\n");
  assert.equal(spawnpBodies.length, 2);
  assert.equal(spawnpBodies[0]?.executable, "eintr_ok");
  assert.equal(spawnpBodies[0]?.searchPath, "/p1:/p2");
  assert.equal(spawnpBodies[0]?.observeStart, true);
  assert.equal(spawnpBodies[1]?.executable, "poll_abort");
  assert.equal(spawnpBodies[1]?.searchPath, "/p1:/p2");
  assert.equal(spawnpBodies[1]?.observeStart, true);
  assert.deepEqual(released3, [52, 53]);
}

async function verifyBarrierPinnedRuntimeStartup(source: Uint8Array): Promise<void> {
  let watchKilledChild: ((pid: number, parentPid: number) => void) | undefined;
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
    onProcessAdmission: (event) => {
      if (event.stage === "starting") {
        watchKilledChild?.(event.pid, event.parentPid);
      }
    },
  });
  try {
    const preview1 = new URL("../browser/preview1-worker.ts", import.meta.url).href;
    runtime.registerAdapter("startup-obs", (context, service) =>
      service.launchWorker(context, {
        worker: preview1,
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
        },
      }),
    );
    await runtime.filesystem.writeFile("/bin/obs", source, { mode: 0o755 });
    await runtime.filesystem.writeFile("/bin/barrier-fail", source, { mode: 0o755 });
    await runtime.filesystem.writeFile("/bin/barrier-killed", source, { mode: 0o755 });
    runtime.registerProgram("/bin/obs", { adapter: "startup-obs", source });
    const supervisor = await (await runtime.processes()).ready();

    // Barrier 1: pin startup of /bin/barrier-fail, deliver SIGUSR1 to parent, wait for handler ack,
    // then fail startup with ENOEXEC and verify full reap + untouched pid.
    const failLoaderEntered = Promise.withResolvers<void>();
    const releaseFailLoader = Promise.withResolvers<Uint8Array>();
    const signalHandled = Promise.withResolvers<void>();
    let failParentPid = 0;
    let failChildPid = 0;
    watchKilledChild = (pid, eventParentPid) => {
      if (failParentPid === 0) {
        failParentPid = pid;
        return;
      }
      if (eventParentPid === failParentPid) failChildPid = pid;
    };
    runtime.registerProgram("/bin/barrier-fail", {
      adapter: "startup-obs",
      source: () => {
        failLoaderEntered.resolve();
        return releaseFailLoader.promise;
      },
    });
    const failHandle = runtime.spawn("/bin/obs", ["barrier-start-fail"], {
      deadlineMs: 30_000,
      stdout: {
        onChunk: (bytes) => {
          if (new TextDecoder().decode(bytes).includes("H")) signalHandled.resolve();
          return undefined;
        },
      },
    });
    await failLoaderEntered.promise;
    assert.ok(failParentPid > 0, "expected parent pid before signaling");
    supervisor.kill(failParentPid, 10);
    await signalHandled.promise;
    releaseFailLoader.reject(new ExecutableFormatError("barrier-pinned bad executable"));
    const failResult = await failHandle.result;
    watchKilledChild = undefined;
    assert.deepEqual(
      failResult.exit,
      { kind: "exited", code: 0, status: 0 },
      new TextDecoder().decode(failResult.stderr.bytes),
    );
    assert.equal(new TextDecoder().decode(failResult.stderr.bytes), "");
    assert.equal(
      new TextDecoder().decode(failResult.stdout.bytes),
      "Hbarrier-start-fail: rc=45 handled=1\n",
    );
    assert.ok(failChildPid > 0, "expected failed child admission pid");
    assert.equal(supervisor.get(failChildPid), undefined, "failed child must already be reaped");

    // Barrier 2: pin startup of /bin/barrier-killed, SIGKILL child before _start -> -ECANCELED ->
    // posix_spawn returns 0 with *pid set and parent reaps WIFSIGNALED/SIGKILL.
    const killLoaderEntered = Promise.withResolvers<void>();
    const releaseKillLoader = Promise.withResolvers<Uint8Array>();
    const childStarted = Promise.withResolvers<number>();
    let parentPid = 0;
    watchKilledChild = (pid, eventParentPid) => {
      if (parentPid === 0) {
        parentPid = pid;
        return;
      }
      if (eventParentPid === parentPid) childStarted.resolve(pid);
    };
    runtime.registerProgram("/bin/barrier-killed", {
      adapter: "startup-obs",
      source: () => {
        killLoaderEntered.resolve();
        return releaseKillLoader.promise;
      },
    });
    const killHandle = runtime.spawn("/bin/obs", ["barrier-killed"], { deadlineMs: 30_000 });
    const [childPid] = await Promise.all([childStarted.promise, killLoaderEntered.promise]);
    watchKilledChild = undefined;
    supervisor.kill(childPid, 9);
    releaseKillLoader.resolve(source);
    const killResult = await killHandle.result;
    assert.deepEqual(killResult.exit, { kind: "exited", code: 0, status: 0 });
    assert.equal(new TextDecoder().decode(killResult.stderr.bytes), "");
    assert.equal(new TextDecoder().decode(killResult.stdout.bytes), "barrier-killed: sig=9\n");
  } finally {
    await runtime.dispose();
  }
}

export async function verifySpawnStartupObservation(source: Uint8Array): Promise<void> {
  await verifyScriptedStartupObservation(new WebAssembly.Module(Uint8Array.from(source)));
  await verifyBarrierPinnedRuntimeStartup(source);
}
