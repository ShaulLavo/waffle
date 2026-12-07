import { expect, test } from "bun:test";
import wabt from "wabt";
import { createRuntime, type Runtime } from "../index.js";
import * as rootExports from "../index.js";
import * as hostExports from "../adapter/host.js";
import * as workerExports from "../adapter/worker.js";
import { allocateTtyFdflags } from "../proc/tty/endpoint.js";
import { allocateTtyTable, TTY_MASTER_INGRESS_CAP } from "../proc/tty/table.js";
import { ProcessErrno, Signal } from "../proc/types.js";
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
      vfsPid: 1,
      caller: ROOT_CALLER,
      lane: area.lane,
      body: area.body,
    });
    const lane = new OwnerRequestLane(area, doorbell);
    const frame = encodeOwnerRequest({
      executable: "/bin/sh",
      argv: ["/bin/sh"],
      env: {},
      cwd: "/",
      job: -1,
      jobLifetime: "caller-fatal",
      setsid: true,
      fds: [{ parent: 0, child: 0 }],
      bindings: [{ fd: 0, reference: 0, rightsBase: 2n, rightsInheriting: 0n }],
      resources: [
        {
          kind: "tty",
          slot: opened!.slot!,
          generation: opened!.generation!,
          endpointId: opened!.endpointId!,
          role: "slave",
          hostTerminalSlave: true,
        },
      ],
      launchData: false,
    });
    const reqId = lane.publish(frame, () => {});
    const deadline = performance.now() + 2000;
    while (lane.result(reqId) === undefined && performance.now() < deadline) await Bun.sleep(1);
    expect(lane.result(reqId)).toBe(-ProcessErrno.PERM);
    expect(allocateTtyFdflags(0).byteLength).toBe(4);
  } finally {
    service.handle({ type: "retire-image", key: 2 });
    service.handle({ type: "release-root", key: 1 });
    service.stop();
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
