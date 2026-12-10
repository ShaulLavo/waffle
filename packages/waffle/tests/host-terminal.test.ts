import { expect, test } from "bun:test";
import wabt from "wabt";
import { createRuntime, type Runtime } from "../index.js";
import * as rootExports from "../index.js";
import * as hostExports from "../adapter/host.js";
import * as workerExports from "../adapter/worker.js";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import { createRuntimeTerminalShell } from "../core/terminal-handle.js";
import {
  allocateTtyFdflags,
  decodeTtyEndpointReply,
  encodeOwnerTtyIoctl,
  encodeOwnerTtyOpenSlave,
} from "../proc/tty/endpoint.js";
import { allocateTtyTable, TTY_MASTER_INGRESS_CAP, TtyIoctl } from "../proc/tty/table.js";
import { EBUSY, EIO } from "../core/control/errno.ts";
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js";
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
} from "../proc/owner/lane.js";
import { encodeOwnerRequest } from "../proc/owner/request-codec.js";
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.js";
import { compileTtyGuests } from "./fixtures/tty-guests.js";
import { TTY } from "./fixtures/tty-paths.js";
import { createWorkerProcessTransport } from "../proc/worker-client.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { ROOT_CALLER } from "../vfs/types.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

const FS_WORKER = new URL("../browser/fs-worker.ts", import.meta.url);
const OWNER_WORKER = new URL("../browser/process-owner-worker.ts", import.meta.url);
const PREVIEW1_WORKER = new URL("../browser/preview1-worker.ts", import.meta.url).href;

function makeRuntime(): Runtime {
  const runtime = createRuntime({
    workers: { fs: FS_WORKER, processOwner: OWNER_WORKER },
    filesystem: { storage: "memory" },
  });
  runtime.registerAdapter("tty-test", async (context, service) =>
    service.launchWorker(context, {
      worker: PREVIEW1_WORKER,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    }),
  );
  return runtime;
}

async function compileWat(wat: string): Promise<Uint8Array<ArrayBuffer>> {
  const compiler = await wabt();
  const parsed = compiler.parseWat("host-terminal-test.wat", wat);
  try {
    const { buffer } = parsed.toBinary({ log: false, write_debug_names: false });
    return new Uint8Array(buffer.slice());
  } finally {
    parsed.destroy();
  }
}

async function installProgram(
  runtime: Runtime,
  path: string,
  source: Uint8Array<ArrayBuffer>,
): Promise<void> {
  runtime.registerProgram(path, { adapter: "tty-test", source });
  await runtime.filesystem.writeFile(path, source, { mode: 0o755 });
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  acc: { text: string },
  marker: string,
): Promise<void> {
  while (!acc.text.includes(marker)) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error(`output closed before ${JSON.stringify(marker)}`);
    acc.text += dec.decode(chunk.value, { stream: true });
  }
}

test("openTerminal validates dimensions, write inputs, and closed-state contracts", async () => {
  const runtime = makeRuntime();
  try {
    expect(() => runtime.openTerminal(null as never)).toThrow(TypeError);
    expect(() => runtime.openTerminal({ cols: 0, rows: 24 })).toThrow(RangeError);
    expect(() => runtime.openTerminal({ cols: 80, rows: 0 })).toThrow(RangeError);
    expect(() => runtime.openTerminal({ cols: -1, rows: 24 })).toThrow(RangeError);
    expect(() => runtime.openTerminal({ cols: 65536, rows: 24 })).toThrow(RangeError);
    expect(() => runtime.openTerminal({ cols: 80.5, rows: 24 })).toThrow(RangeError);
    expect(() => runtime.openTerminal({ cols: Number.NaN, rows: 24 })).toThrow(RangeError);

    const tty = runtime.openTerminal();
    expect(() => tty.write("bad" as never)).toThrow(TypeError);
    expect(tty.write(new Uint8Array(0))).toBe(0);
    expect(() => tty.resize(0, 24)).toThrow(RangeError);
    expect(() => tty.resize(80, 65536)).toThrow(RangeError);
    expect(() => tty.resize(80, 24.5)).toThrow(RangeError);

    // Pre-open writes are bounded at TTY_MASTER_INGRESS_CAP (65_536) synchronously.
    const big = new Uint8Array(TTY_MASTER_INGRESS_CAP + 1024).fill(65);
    expect(tty.write(big)).toBe(TTY_MASTER_INGRESS_CAP);
    expect(tty.write(new Uint8Array([66]))).toBe(0);

    // Reject combining stdout/stderr capture objects with a RuntimeTerminal.
    expect(() =>
      runtime.spawn("/bin/echo", [], { terminal: tty, stdout: { limitBytes: 1024 } }),
    ).toThrow(TypeError);
    expect(() =>
      runtime.spawn("/bin/echo", [], { terminal: tty, stderr: { limitBytes: 1024 } }),
    ).toThrow(TypeError);

    // Close is idempotent, ends output cleanly, rejects writable(), and blocks spawn/write.
    tty.close();
    tty.close();
    tty.resize(100, 30); // no-op after close
    expect(() => tty.write(new Uint8Array([65]))).toThrow("Terminal is closed");
    await expect(tty.writable()).rejects.toThrow("Terminal is closed");
    expect(() => runtime.spawn("/bin/echo", [], { terminal: tty })).toThrow("Terminal is closed");
    const reader = tty.output.getReader();
    expect((await reader.read()).done).toBe(true);
  } finally {
    await runtime.dispose();
  }
});

test("spawn rejects a RuntimeTerminal from another runtime", async () => {
  const runtime1 = makeRuntime();
  let tty1;
  try {
    tty1 = runtime1.openTerminal({ cols: 80, rows: 24 });
  } finally {
    await runtime1.dispose();
  }
  const runtime2 = makeRuntime();
  try {
    expect(() => runtime2.spawn("/bin/echo", [], { terminal: tty1 })).toThrow(
      "Terminal belongs to another runtime",
    );
  } finally {
    await runtime2.dispose();
  }
});

test("pre-open tty.write flushes to guest, cmd.kill preserves terminal for next command, and tty.close sends SIGHUP", async () => {
  const runtime = makeRuntime();
  try {
    const guests = await compileTtyGuests();
    await installProgram(runtime, TTY.hostCpuLoop, guests[TTY.hostCpuLoop]!);

    // Simple canonical echo guest: reads one line (up to 64 bytes) from fd 0 and writes it to fd 1.
    const echoGuest = await compileWat(`(module
      (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 1)
      (func (export "_start")
        (i32.store (i32.const 16) (i32.const 1024))
        (i32.store (i32.const 20) (i32.const 64))
        (if (call $fd_read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 24))
          (then unreachable))
        (i32.store (i32.const 16) (i32.const 1024))
        (i32.store (i32.const 20) (i32.load (i32.const 24)))
        (if (call $fd_write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 28))
          (then unreachable))
        (call $exit (i32.const 0))))`);
    await installProgram(runtime, "/bin/echo-line", echoGuest);

    // 1. Pre-open write buffers synchronously before open completes and is read by the first guest.
    const tty = runtime.openTerminal({ cols: 80, rows: 24 });
    expect(tty.write(enc.encode("preopen\n"))).toBe(8);
    const reader = tty.output.getReader();
    const acc = { text: "" };
    const first = runtime.spawn("/bin/echo-line", [], { terminal: tty });
    await readUntil(reader, acc, "preopen\r\n");
    const firstRes = await first.result;
    expect(firstRes.exit).toMatchObject({ kind: "exited", code: 0 });

    // 2. cmd.kill() stops only the running command; the terminal remains open for a subsequent command.
    const spinner = runtime.spawn(TTY.hostCpuLoop, [], { terminal: tty });
    await readUntil(reader, acc, "SPIN\r\n");
    const killedRes = await spinner.kill();
    expect(killedRes.exit).toMatchObject({ kind: "signaled", code: Signal.SIGKILL });
    expect(killedRes.stopRequested).toBe("kill");

    const afterKill = runtime.spawn("/bin/echo-line", [], { terminal: tty });
    expect(tty.write(enc.encode("alive\n"))).toBe(6);
    await readUntil(reader, acc, "alive\r\n");
    const afterKillRes = await afterKill.result;
    expect(afterKillRes.exit).toMatchObject({ kind: "exited", code: 0 });

    // 3. tty.close() delivers SIGHUP to a running guest session and ends output cleanly.
    acc.text = "";
    const hungUp = runtime.spawn(TTY.hostCpuLoop, [], { terminal: tty });
    await readUntil(reader, acc, "SPIN\r\n");
    tty.close();
    const hungUpRes = await hungUp.result;
    expect(hungUpRes.exit).toMatchObject({ kind: "signaled", code: Signal.SIGHUP });
    expect((await reader.read()).done).toBe(true);
  } finally {
    await runtime.dispose();
  }
});

test("runtime.dispose closes open terminals cleanly and rejects pending operations", async () => {
  const runtime = makeRuntime();
  const tty = runtime.openTerminal({ cols: 80, rows: 24 });
  expect(tty.write(enc.encode("x"))).toBe(1);
  await runtime.dispose();
  expect(() => tty.write(enc.encode("y"))).toThrow("Runtime is disposed");
  await expect(tty.writable()).rejects.toThrow("Runtime is disposed");
});

test("guest spawn forging hostTerminalSlave is rejected with EPERM", async () => {
  const messages: OwnerPageMessage[] = [];
  const service = new ProcessOwnerService({
    postMessage(msg: OwnerPageMessage) {
      messages.push(msg);
    },
  });
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
  const root = createWorkerProcessTransport({ capacity: 16 });
  const registry = new PipePublicationRegistry({ processCapacity: 16, cellsPerProcess: 16 });
  const ttyTable = allocateTtyTable();
  const vfsAllocator = new SharedArrayBuffer(8);
  Atomics.store(new Int32Array(vfsAllocator), 0, 2);
  try {
    service.handle({ type: "doorbell", doorbell });
    service.handle({
      type: "root",
      key: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      contextKey: 0,
      identity: root.identity,
      pipeRegistry: registry.handle(),
      ttyTable,
      vfsAllocator,
    });
    service.handle({ type: "host-tty-open", id: 9001, root: 1, cols: 80, rows: 24 });
    const opened = messages.find(
      (msg): msg is Extract<OwnerPageMessage, { type: "host-tty-opened" }> =>
        msg.type === "host-tty-opened" && msg.id === 9001,
    );
    expect(opened?.ok).toBe(true);

    const area = allocateOwnerRequestArea();
    service.handle({
      type: "image",
      key: 2,
      root: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      generation: root.generation,
      contextKey: 1,
      caller: ROOT_CALLER,
      lane: area.lane,
      body: area.body,
    });
    const lane = new OwnerRequestLane(area, doorbell);
    const runFrame = async (frame: Uint8Array): Promise<number | undefined> => {
      const reqId = lane.publish(frame, () => {});
      const deadline = performance.now() + 2000;
      while (lane.result(reqId) === undefined && performance.now() < deadline) await Bun.sleep(1);
      return lane.result(reqId);
    };
    const baseReq = {
      executable: "/bin/sh",
      argv: ["/bin/sh"],
      env: {},
      cwd: "/",
      job: -1,
      jobLifetime: "caller-fatal" as const,
      setsid: true,
      launchData: false,
    };
    const slaveResource = {
      kind: "tty" as const,
      slot: opened!.slot!,
      generation: opened!.generation!,
      endpointId: opened!.endpointId!,
      role: "slave" as const,
      hostTerminalSlave: true,
    };
    // 1. Regular guest spawn with hostTerminalSlave
    expect(
      await runFrame(
        encodeOwnerRequest({
          ...baseReq,
          fds: [{ parent: 0, child: 0 }],
          bindings: [{ fd: 0, reference: 0, rightsBase: 2n, rightsInheriting: 0n }],
          resources: [slaveResource],
        }),
      ),
    ).toBe(-ProcessErrno.PERM);
    // 2. Exact-descriptor guest spawn with hostTerminalSlave
    expect(
      await runFrame(
        encodeOwnerRequest({
          ...baseReq,
          exactDescriptors: true,
          fds: [],
          bindings: [{ fd: 0, reference: 0, rightsBase: 2n, rightsInheriting: 0n }],
          resources: [slaveResource],
        }),
      ),
    ).toBe(-ProcessErrno.PERM);
    // 3. Guest spawn with hostTerminalMaster (without slave resource)
    expect(
      await runFrame(
        encodeOwnerRequest({
          ...baseReq,
          hostTerminalMaster: opened!.endpointId!,
          fds: [],
          bindings: [],
          resources: [],
        }),
      ),
    ).toBe(-ProcessErrno.PERM);
    // 4. Guest spawn with hostPrograms
    expect(
      await runFrame(
        encodeOwnerRequest({
          ...baseReq,
          hostPrograms: "guest",
          fds: [],
          bindings: [],
          resources: [],
        }),
      ),
    ).toBe(-ProcessErrno.PERM);
    expect(allocateTtyFdflags(0).byteLength).toBe(4);
  } finally {
    service.handle({ type: "retire-image", key: 2 });
    service.handle({ type: "release-root", key: 1 });
    service.stop();
  }
});

test("program policy stays per-command across terminal reuse, descendants, and exec", async () => {
  const runtime = makeRuntime();
  try {
    await runtime.filesystem.ready();
    const compiledBytes = await compileWat(`(module
      (memory (export "memory") 1)
      (func (export "_start"))
    )`);
    const compiledModule = await WebAssembly.compile(compiledBytes);
    runtime.registerProgram("/bin/compiled-mod", {
      adapter: "tty-test",
      module: compiledModule,
      cooperative: true,
    });
    await runtime.filesystem.writeFile("/bin/compiled-mod", compiledBytes, { mode: 0o755 });

    const spawnJson = JSON.stringify({
      executable: "/bin/compiled-mod",
      argv: ["/bin/compiled-mod"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
    });
    const execJson = JSON.stringify({
      executable: "/bin/compiled-mod",
      argv: ["/bin/compiled-mod"],
      env: {},
      cwd: "/",
      fds: [],
    });
    const escape = (s: string) =>
      Array.from(enc.encode(s), (b) => "\\" + b.toString(16).padStart(2, "0")).join("");

    const spawnChild = await compileWat(`(module
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (import "runtime_proc" "job_of" (func $job_of (param i32) (result i32)))
      (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const 1024) "${escape(spawnJson)}")
      (func (export "_start")
        (local $pid i32)
        (local $job i32)
        (local.set $pid (call $spawn (i32.const 1024) (i32.const ${enc.encode(spawnJson).byteLength})))
        (if (i32.le_s (local.get $pid) (i32.const 0)) (then (call $exit (i32.const 10))))
        (local.set $job (call $job_of (local.get $pid)))
        (drop (call $wait_job (local.get $job) (i32.const 0) (i32.const 64)))
        ;; outcome kind at 64: 0=exited, 1=signaled, 2=start-failed; code at 68
        (if (i32.ne (i32.load (i32.const 64)) (i32.const 0)) (then (call $exit (i32.const 20))))
        (call $exit (i32.load (i32.const 68)))
      )
    )`);
    await installProgram(runtime, "/bin/spawn-compiled", spawnChild);

    const execChild = await compileWat(`(module
      (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const 1024) "${escape(execJson)}")
      (func (export "_start")
        (call $exit (i32.sub (i32.const 0) (call $exec (i32.const 1024) (i32.const ${enc.encode(execJson).byteLength}))))
      )
    )`);
    await installProgram(runtime, "/bin/exec-compiled", execChild);

    const tty = runtime.openTerminal({ cols: 80, rows: 24 });
    try {
      // 1. Default byte-backed rejects compiled module
      const r1 = await runtime.run("/bin/compiled-mod", [], { terminal: tty });
      expect(r1.exit?.kind).toBe("start-failed");
      // 2. Explicit guest policy admits compiled module
      const r2 = await runtime.run("/bin/compiled-mod", [], { terminal: tty, programs: "guest" });
      expect(r2.exit).toEqual({ kind: "exited", code: 0, status: 0 });
      // 3. Subsequent default byte-backed on the SAME terminal still rejects compiled module
      const r3 = await runtime.run("/bin/compiled-mod", [], { terminal: tty });
      expect(r3.exit?.kind).toBe("start-failed");

      // 4. Descendant inherits guest policy, then byte-backed command's descendant stays byte-backed
      const dGuest = await runtime.run("/bin/spawn-compiled", [], {
        terminal: tty,
        programs: "guest",
      });
      expect(dGuest.exit).toEqual({ kind: "exited", code: 0, status: 0 });
      const dBytes = await runtime.run("/bin/spawn-compiled", [], { terminal: tty });
      expect(dBytes.exit).toEqual({ kind: "exited", code: 20, status: 20 });

      // 5. Exec inherits guest policy, then byte-backed command's exec stays byte-backed
      const eGuest = await runtime.run("/bin/exec-compiled", [], {
        terminal: tty,
        programs: "guest",
      });
      expect(eGuest.exit).toEqual({ kind: "exited", code: 0, status: 0 });
      const eBytes = await runtime.run("/bin/exec-compiled", [], { terminal: tty });
      expect(eBytes.exit).toEqual({
        kind: "exited",
        code: ProcessErrno.ACCES,
        status: ProcessErrno.ACCES,
      });
    } finally {
      tty.close();
    }
  } finally {
    await runtime.dispose();
  }
});

test("close and runtime disposal wake pending pre-open reads and writable waits promptly", async () => {
  // 1. Shell layer with a deliberately deferred backend load
  const fakeRuntime = { disposed: false };
  const abort = new AbortController();
  const deferredBackend = Promise.withResolvers<never>();
  const shellClose = createRuntimeTerminalShell({
    runtime: fakeRuntime,
    disposeSignal: abort.signal,
    cols: 80,
    rows: 24,
    loadBackend: () => deferredBackend.promise,
  });
  const closeReader = shellClose.output.getReader();
  const pendingRead = closeReader.read();
  expect(shellClose.write(new Uint8Array(TTY_MASTER_INGRESS_CAP))).toBe(TTY_MASTER_INGRESS_CAP);
  expect(shellClose.write(new Uint8Array(1))).toBe(0);
  const pendingWritable = shellClose.writable();
  await Promise.resolve();
  await Promise.resolve();
  shellClose.close();
  expect(await pendingRead).toEqual({ value: undefined, done: true });
  await expect(pendingWritable).rejects.toThrow(/closed/i);

  // 2. Shell layer waking on runtime disposal abort while backend load is deferred
  const disposeAbort = new AbortController();
  const disposedRuntime = { disposed: false };
  const shellDispose = createRuntimeTerminalShell({
    runtime: disposedRuntime,
    disposeSignal: disposeAbort.signal,
    cols: 80,
    rows: 24,
    loadBackend: () => deferredBackend.promise,
  });
  const disposeReader = shellDispose.output.getReader();
  const readOnDispose = disposeReader.read();
  expect(shellDispose.write(new Uint8Array(TTY_MASTER_INGRESS_CAP))).toBe(TTY_MASTER_INGRESS_CAP);
  const writableOnDispose = shellDispose.writable();
  await Promise.resolve();
  await Promise.resolve();
  disposedRuntime.disposed = true;
  disposeAbort.abort();
  expect(await readOnDispose).toEqual({ value: undefined, done: true });
  await expect(writableOnDispose).rejects.toThrow(/disposed/i);

  // 3. Backend layer awaiting broker.ready() behind an explicit barrier
  const brokerGateEntered = Promise.withResolvers<void>();
  const brokerGateRelease = Promise.withResolvers<void>();
  const runtime = createRuntime({
    workers: { fs: FS_WORKER, processOwner: OWNER_WORKER },
    filesystem: { storage: "memory" },
    processHost(options) {
      const real = new BrowserProcessBroker(options);
      const origReady = real.ready.bind(real);
      real.ready = async () => {
        brokerGateEntered.resolve();
        await brokerGateRelease.promise;
        return origReady();
      };
      return real;
    },
  });
  try {
    const tty = runtime.openTerminal({ cols: 80, rows: 24 });
    const reader = tty.output.getReader();
    const backendRead = reader.read();
    expect(tty.write(new Uint8Array(TTY_MASTER_INGRESS_CAP))).toBe(TTY_MASTER_INGRESS_CAP);
    const backendWritable = tty.writable();
    await brokerGateEntered.promise;
    // Close while HostTerminalBackend.open() is parked inside broker.ready()
    tty.close();
    expect(await backendRead).toEqual({ value: undefined, done: true });
    await expect(backendWritable).rejects.toThrow(/closed/i);
  } finally {
    brokerGateRelease.resolve();
    await runtime.dispose();
  }
});

test("controlling terminal attaches even when stdio is all closed, and overlapping spawns fail with EBUSY", async () => {
  const runtime = makeRuntime();
  try {
    await runtime.filesystem.ready();
    // Guest with stdio all closed: opens /dev/tty on preopen fd 3, verifies 80x24, prints READY,
    // waits for resize to 111x37 via SIGWINCH, prints RESIZED, then spins until SIGINT (^C).
    const cttyGuest = await compileWat(`(module
      (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "tty_ioctl" (func $ioctl (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
      (import "runtime_proc" "interrupted" (func $interrupted (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 256) "dev/tty")
      (data (i32.const 320) "READY\\0a")
      (data (i32.const 352) "RESIZED\\0a")
      (func (export "_start")
        (local $fd i32)
        ;; Open /dev/tty via root preopen fd 3 (O_RDWR rights: READ|WRITE|POLL|FILESTAT)
        (if (call $path_open
              (i32.const 3) (i32.const 0)
              (i32.const 256) (i32.const 7)
              (i32.const 0)
              (i64.const 0x1fff_ffff) (i64.const 0)
              (i32.const 0) (i32.const 64))
          (then (call $exit (i32.const 10))))
        (local.set $fd (i32.load (i32.const 64)))
        ;; Verify initial winsize 80x24 via TIOCGWINSZ (rows at 128, cols at 130)
        (if (call $ioctl (local.get $fd) (i32.const ${TtyIoctl.TIOCGWINSZ}) (i32.const 128))
          (then (call $exit (i32.const 11))))
        (if (i32.ne (i32.load16_u (i32.const 128)) (i32.const 24)) (then (call $exit (i32.const 12))))
        (if (i32.ne (i32.load16_u (i32.const 130)) (i32.const 80)) (then (call $exit (i32.const 13))))
        ;; Catch SIGWINCH (28)
        (drop (call $signal (i32.const 28) (i32.const 2)))
        ;; Write READY\\n to /dev/tty
        (i32.store (i32.const 0) (i32.const 320))
        (i32.store (i32.const 4) (i32.const 6))
        (drop (call $fd_write (local.get $fd) (i32.const 0) (i32.const 1) (i32.const 16)))
        ;; Spin until SIGWINCH arrives and winsize updates to 111x37
        (block $resized
          (loop $wait_winch
            (if (i32.eq (call $interrupted) (i32.const 28))
              (then
                (drop (call $ioctl (local.get $fd) (i32.const ${TtyIoctl.TIOCGWINSZ}) (i32.const 128)))
                (if (i32.and
                      (i32.eq (i32.load16_u (i32.const 128)) (i32.const 37))
                      (i32.eq (i32.load16_u (i32.const 130)) (i32.const 111)))
                  (then (br $resized)))))
            (br $wait_winch)
          )
        )
        ;; Write RESIZED\\n to /dev/tty
        (i32.store (i32.const 0) (i32.const 352))
        (i32.store (i32.const 4) (i32.const 8))
        (drop (call $fd_write (local.get $fd) (i32.const 0) (i32.const 1) (i32.const 16)))
        ;; Spin until SIGINT (^C) kills this foreground session
        (loop $spin (br $spin))
      )
    )`);
    await installProgram(runtime, "/bin/ctty-only", cttyGuest);
    const noopGuest = await compileWat(`(module
      (memory (export "memory") 1)
      (func (export "_start"))
    )`);
    await installProgram(runtime, "/bin/noop", noopGuest);

    const tty = runtime.openTerminal({ cols: 80, rows: 24 });
    const reader = tty.output.getReader();
    const acc = { text: "" };
    try {
      // 1. Spawn with ALL stdio closed: still gets controlling terminal via /dev/tty + SIGWINCH + SIGINT
      const cmd1 = runtime.spawn("/bin/ctty-only", [], {
        terminal: tty,
        stdin: "closed",
        stdout: "closed",
        stderr: "closed",
      });
      void cmd1.result.catch(() => {});
      await readUntil(reader, acc, "READY\r\n");

      // 2. Overlapping spawn on the SAME terminal rejects cleanly with EBUSY instead of silently lacking ctty
      const overlapping = runtime.spawn("/bin/noop", [], { terminal: tty });
      let overlapError: unknown;
      try {
        await overlapping.result;
      } catch (error) {
        overlapError = error;
      }
      expect(overlapError).toBeInstanceOf(ProcessError);
      expect((overlapError as ProcessError).errno).toBe(EBUSY);

      // 3. First command still owns the controlling terminal: resize -> SIGWINCH, then ^C -> SIGINT
      tty.resize(111, 37);
      await readUntil(reader, acc, "RESIZED\r\n");
      expect(tty.write(new Uint8Array([0x03]))).toBe(1);
      const r1 = await cmd1.result;
      expect(r1.exit).toEqual({ kind: "signaled", code: Signal.SIGINT, status: 130 });

      // 4. After first command exits, a sequential command on the same terminal succeeds cleanly
      const r3 = await runtime.run("/bin/noop", [], { terminal: tty });
      expect(r3.exit).toEqual({ kind: "exited", code: 0, status: 0 });
    } finally {
      reader.releaseLock();
      tty.close();
    }
  } finally {
    await runtime.dispose();
  }
});

test("pre-open output cancel, immediate close, and early cmd.kill settle cleanly without leaking", async () => {
  const runtime = makeRuntime();
  try {
    await runtime.filesystem.ready();
    const guests = await compileTtyGuests();
    await installProgram(runtime, TTY.hostCpuLoop, guests[TTY.hostCpuLoop]!);

    // 1. Cancel output before PTY finishes opening, then close.
    const ttyCancel = runtime.openTerminal({ cols: 80, rows: 24 });
    const cancelReader = ttyCancel.output.getReader();
    const pendingRead = cancelReader.read();
    await cancelReader.cancel();
    expect(await pendingRead).toEqual({ value: undefined, done: true });
    ttyCancel.close();

    // 2. Immediate close while a pull is pending before PTY finishes opening.
    const ttyClose = runtime.openTerminal({ cols: 80, rows: 24 });
    const closeReader = ttyClose.output.getReader();
    const readOnClose = closeReader.read();
    ttyClose.close();
    expect(await readOnClose).toEqual({ value: undefined, done: true });

    // 3. Kill spawned command before PTY finishes opening, then close terminal cleanly.
    const ttyEarlyKill = runtime.openTerminal({ cols: 80, rows: 24 });
    ttyEarlyKill.resize(100, 30);
    ttyEarlyKill.resize(80, 24);
    const cmd = runtime.spawn(TTY.hostCpuLoop, [], { terminal: ttyEarlyKill });
    cmd.kill();
    const result = await cmd.result;
    expect(result.exit).toBeNull();
    ttyEarlyKill.close();
  } finally {
    await runtime.dispose();
  }
});

test("repeated output reads do not retain promise reactions on shell or backend", async () => {
  // 1. Shell layer: 20,000 immediately-ready 1-byte reads stay flat in memory
  const fakeRuntime = { disposed: false };
  const shell = createRuntimeTerminalShell({
    runtime: fakeRuntime,
    cols: 80,
    rows: 24,
    loadBackend: async () => ({
      write: () => 0,
      writable: async () => {},
      async pullOutput(controller) {
        const chunk = new Uint8Array(1);
        chunk[0] = 0x61;
        controller.enqueue(chunk);
      },
      cancelOutput() {},
      resize() {},
      close() {},
      acquireLease: async () => ({}),
    }),
  });
  const reader = shell.output.getReader();
  expect((await reader.read()).value?.byteLength).toBe(1);
  Bun.gc(true);
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 20_000; i++) {
    const res = await reader.read();
    if (res.done || res.value.byteLength !== 1) throw new Error("unexpected EOF");
  }
  Bun.gc(true);
  const afterReads = process.memoryUsage().heapUsed;
  expect(afterReads - before).toBeLessThan(1_500_000);
  await reader.cancel();
  shell.close();

  // 2. Live backend layer: 500 sequential small chunks through real workers stay clean on close
  const runtime = makeRuntime();
  try {
    await runtime.filesystem.ready();
    const burst = await compileWat(`(module
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 128) "x")
      (func (export "_start")
        (local $i i32)
        (loop $next
          (i32.store (i32.const 0) (i32.const 128))
          (i32.store (i32.const 4) (i32.const 1))
          (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 16)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $next (i32.lt_u (local.get $i) (i32.const 500)))
        )
      )
    )`);
    await installProgram(runtime, "/bin/burst", burst);
    const tty = runtime.openTerminal({ cols: 80, rows: 24 });
    const liveReader = tty.output.getReader();
    const cmd = runtime.spawn("/bin/burst", [], { terminal: tty });
    let total = 0;
    while (total < 500) {
      const chunk = await liveReader.read();
      if (chunk.done) throw new Error("unexpected EOF");
      total += chunk.value.byteLength;
    }
    expect((await cmd.result).exit).toEqual({ kind: "exited", code: 0, status: 0 });
    liveReader.releaseLock();
    tty.close();
  } finally {
    await runtime.dispose();
  }
});

test("host attachment reservation excludes guest open/TIOCSCTTY, releases on rollback, and fails closed on mid-spawn close", async () => {
  const root = createWorkerProcessTransport({ foreground: false });
  const ttyTable = allocateTtyTable();
  const pipes = new PipePublicationRegistry();
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
  const messages: OwnerPageMessage[] = [];
  let preparedEntered = Promise.withResolvers<void>();
  let preparedGate: Promise<void> | undefined;
  const service = new ProcessOwnerService(
    {
      postMessage(message) {
        messages.push(message);
      },
    },
    async (step) => {
      if (step === "prepared" && preparedGate) {
        preparedEntered.resolve();
        await preparedGate;
      }
    },
  );
  const hostArea = allocateOwnerRequestArea();
  const guestArea = allocateOwnerRequestArea();
  try {
    service.handle({ type: "doorbell", doorbell });
    service.handle({
      type: "root",
      key: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      contextKey: 0,
      identity: root.identity,
      pipeRegistry: pipes.handle(),
      ttyTable,
      vfsAllocator: new SharedArrayBuffer(16),
    });
    service.handle({
      type: "image",
      key: 2,
      root: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      generation: 1,
      contextKey: 1,
      caller: ROOT_CALLER,
      hostCommand: true,
      lane: hostArea.lane,
      body: hostArea.body,
    });
    service.handle({
      type: "image",
      key: 3,
      root: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      generation: 1,
      contextKey: 1,
      caller: ROOT_CALLER,
      lane: guestArea.lane,
      body: guestArea.body,
    });

    const openHostMaster = (id: number) => {
      service.handle({ type: "host-tty-open", id, root: 1, cols: 80, rows: 24 });
      const reply = messages.find(
        (m): m is Extract<OwnerPageMessage, { type: "host-tty-opened" }> =>
          m.type === "host-tty-opened" && m.id === id,
      );
      if (!reply || !reply.ok) throw new Error(`host-tty-open ${id} failed`);
      return reply;
    };

    const hostLane = new OwnerRequestLane(hostArea, doorbell);
    const guestLane = new OwnerRequestLane(guestArea, doorbell);
    const waitResult = async (lane: OwnerRequestLane, reqId: number): Promise<number> => {
      const deadline = performance.now() + 2000;
      while (lane.result(reqId) === undefined && performance.now() < deadline) await Bun.sleep(1);
      const res = lane.result(reqId);
      if (res === undefined) throw new Error("owner request timed out");
      return res;
    };
    const hostSpawnFrame = (masterEndpointId: number) =>
      encodeOwnerRequest({
        executable: "/bin/sh",
        argv: ["/bin/sh"],
        env: {},
        cwd: "/",
        job: -1,
        jobLifetime: "caller-fatal",
        setsid: true,
        hostTerminalMaster: masterEndpointId,
        hostPrograms: "byte-backed",
        fds: [],
        bindings: [],
        resources: [],
        launchData: false,
      });

    // Subtest A: While host spawn is paused at "prepared", competing guest open (no O_NOCTTY) and
    // TIOCSCTTY must NOT steal the controlling terminal; once resumed, host spawn commits cleanly.
    const m1 = openHostMaster(101);
    preparedEntered = Promise.withResolvers<void>();
    const releaseA = Promise.withResolvers<void>();
    preparedGate = releaseA.promise;
    const spawnReqA = hostLane.publish(hostSpawnFrame(m1.endpointId!), () => {});
    await preparedEntered.promise;

    const openSlaveReq = guestLane.publish(
      encodeOwnerTtyOpenSlave(m1.slot!, m1.generation!, 0),
      () => {},
    );
    expect(await waitResult(guestLane, openSlaveReq)).toBe(0);
    const slaveEp = decodeTtyEndpointReply(guestLane.reply(openSlaveReq)).endpointId;
    expect(slaveEp).toBeGreaterThan(0);
    const gsidReq = guestLane.publish(
      encodeOwnerTtyIoctl(slaveEp, TtyIoctl.TIOCGSID, 0, new Uint8Array(0)),
      () => {},
    );
    expect(await waitResult(guestLane, gsidReq)).toBe(-ProcessErrno.NOTTY);
    const scttyReq = guestLane.publish(
      encodeOwnerTtyIoctl(slaveEp, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0)),
      () => {},
    );
    expect(await waitResult(guestLane, scttyReq)).toBe(-ProcessErrno.PERM);

    releaseA.resolve();
    preparedGate = undefined;
    const childPidA = await waitResult(hostLane, spawnReqA);
    expect(childPidA).toBeGreaterThan(0);

    // Subtest B: Spawn rollback while reserved releases pendingHostAttach so next spawn succeeds.
    const m2 = openHostMaster(102);
    preparedEntered = Promise.withResolvers<void>();
    const failB = Promise.withResolvers<void>();
    preparedGate = failB.promise;
    const spawnReqB1 = hostLane.publish(hostSpawnFrame(m2.endpointId!), () => {});
    await preparedEntered.promise;
    failB.reject(new ProcessError(ProcessErrno.AGAIN, "simulated rollback"));
    preparedGate = undefined;
    expect(await waitResult(hostLane, spawnReqB1)).toBe(-ProcessErrno.AGAIN);
    const spawnReqB2 = hostLane.publish(hostSpawnFrame(m2.endpointId!), () => {});
    expect(await waitResult(hostLane, spawnReqB2)).toBeGreaterThan(0);

    // Subtest C: Host master close while spawn is paused at "prepared" fails spawn with -EIO and publishes no launch.
    const m3 = openHostMaster(103);
    preparedEntered = Promise.withResolvers<void>();
    const releaseC = Promise.withResolvers<void>();
    preparedGate = releaseC.promise;
    const launchesBeforeC = messages.filter((m) => m.type === "launch").length;
    const spawnReqC = hostLane.publish(hostSpawnFrame(m3.endpointId!), () => {});
    await preparedEntered.promise;
    service.handle({ type: "host-tty-close", root: 1, endpointId: m3.endpointId! });
    releaseC.resolve();
    preparedGate = undefined;
    expect(await waitResult(hostLane, spawnReqC)).toBe(-EIO);
    expect(messages.filter((m) => m.type === "launch").length).toBe(launchesBeforeC);
  } finally {
    service.handle({ type: "retire-image", key: 3 });
    service.handle({ type: "retire-image", key: 2 });
    service.handle({ type: "release-root", key: 1 });
    service.stop();
  }
});

test("cutover symmetry: legacy page-side terminal exports and pty_* imports are gone", () => {
  const removedExports = [
    "TERMINAL_SESSION_LIMITS",
    "createTerminalSession",
    "createTerminalInput",
    "createTerminalInputPolicy",
    "claimTerminalAuthority",
    "captureTerminalProcessLifetime",
    "pushTerminalInput",
    "terminalControls",
    "attachTerminal",
    "attachTerminalInput",
    "pty_open",
  ];
  for (const mod of [rootExports, hostExports, workerExports] as const) {
    for (const name of removedExports) {
      expect(name in mod, `${name} must not be exported`).toBe(false);
    }
  }
});
