import { afterEach, expect, test } from "bun:test";
import { EINTR } from "../core/control/errno.js";
import { DispatchFlags, RuntimeSignalMode } from "../core/control/signal-restart.js";
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js";
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js";
import type { Runtime } from "../runtime.js";
import { PollKind } from "../proc/abi/poll.js";
import { Signal, WaitIdOptions, WaitIdType } from "../proc/types.js";
import { compileWat, createStopRuntime } from "./fixtures/stop-runtime.js";

// FIFOs and signals through the real runtime and Workers. A guest parked in a FIFO open meets a
// signal as Linux's `fifo_open` does: a handled signal ends the open with EINTR, or restarts it when
// the handler is `SA_RESTART`, and a job stop stops the process while its open is parked. A write
// with no reader left raises SIGPIPE, whose default action ends the writer.

const HANG_CAP_MS = 10_000;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const decoder = new TextDecoder();
const encoder = new TextEncoder();
/** The preopened `/` every spawned guest starts with. */
const ROOT_FD = 3;
const FIFO_MODE = 0o644;
/** Where the parent's `waitid` writes its result; the status follows the code. */
const WAITID_OUT = 300;

function watBytes(text: string): string {
  return Array.from(encoder.encode(text), (byte) => "\\" + byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/**
 * Makes FIFO `name`, prints `opening`, and opens it for reading. With `handler`, SIGUSR1 runs a
 * handler that prints `H`, `SA_RESTART` or not. `expectEintr`: the open must fail with EINTR
 * (prints `E`); otherwise it must open, and the guest reads one byte and prints it.
 */
function readerWat(name: string, handler: "none" | "plain" | "restart", expectEintr: boolean) {
  const flags =
    handler === "restart" ? DispatchFlags.RAN | DispatchFlags.SA_RESTART : DispatchFlags.RAN;
  const dispatch =
    handler === "none"
      ? ""
      : `
        (func (export "__waffle_signal_dispatch") (result i32)
          (if (i32.ne (call $claim_signal (i32.const 64)) (i32.const ${Signal.SIGUSR1}))
            (then (return (i32.const ${DispatchFlags.NONE}))))
          (i32.store (i32.const 0) (i32.add (i32.load (i32.const 0)) (i32.const 1)))
          (call $emit (i32.const 120) (i32.const 1))
          (i32.const ${flags}))`;
  const install =
    handler === "none"
      ? ""
      : `(drop (call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.HANDLE})))`;
  const after = expectEintr
    ? `
          (if (i32.ne (local.get $rc) (i32.const ${EINTR})) (then (call $proc_exit (i32.const 4))))
          (if (i32.eqz (local.get $ran)) (then (call $proc_exit (i32.const 5))))
          (call $emit (i32.const 130) (i32.const 2))
          (call $proc_exit (i32.const 0))`
    : `
          (if (local.get $rc) (then (call $proc_exit (i32.const 6))))
          (i32.store (i32.const 40) (i32.const 320))
          (i32.store (i32.const 44) (i32.const 1))
          (if (call $fd_read (i32.load (i32.const 300)) (i32.const 40) (i32.const 1) (i32.const 48))
            (then (call $proc_exit (i32.const 7))))
          (call $emit (i32.const 320) (i32.const 1))
          (call $proc_exit (i32.const 0))`;
  return `
      (module
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_fs" "path_mkfifo" (func $mkfifo (param i32 i32 i32 i32) (result i32)))
        (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
        (import "runtime_proc" "claim_signal" (func $claim_signal (param i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 100) "opening\\0a")
        (data (i32.const 120) "H")
        (data (i32.const 130) "E\\0a")
        (data (i32.const 200) "${watBytes(name)}")
        (func $emit (param $offset i32) (param $length i32)
          (i32.store (i32.const 56) (local.get $offset))
          (i32.store (i32.const 60) (local.get $length))
          (drop (call $fd_write (i32.const 1) (i32.const 56) (i32.const 1) (i32.const 64))))
        ${dispatch}
        (func (export "_start")
          (local $rc i32)
          (local $ran i32)
          ${install}
          (drop (call $mkfifo (i32.const ${ROOT_FD}) (i32.const 200) (i32.const ${name.length}) (i32.const ${FIFO_MODE})))
          (call $emit (i32.const 100) (i32.const 8))
          (local.set $rc (call $path_open (i32.const ${ROOT_FD}) (i32.const 0) (i32.const 200) (i32.const ${name.length})
            (i32.const 0) (i64.const ${RIGHT_FD_READ}) (i64.const 0) (i32.const 0) (i32.const 300)))
          ;; Whether the handler ran before the open returned, read before any other call can run it.
          (local.set $ran (i32.load (i32.const 0)))
          ${after})
      )`;
}

/** Opens FIFO `name` for writing, writes `x` and exits. */
function writerWat(name: string) {
  return `
      (module
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (memory (export "memory") 1)
        (data (i32.const 100) "x")
        (data (i32.const 200) "${watBytes(name)}")
        (func (export "_start")
          (local $rc i32)
          (local.set $rc (call $path_open (i32.const ${ROOT_FD}) (i32.const 0) (i32.const 200) (i32.const ${name.length})
            (i32.const 0) (i64.const ${RIGHT_FD_WRITE}) (i64.const 0) (i32.const 0) (i32.const 300)))
          (if (local.get $rc) (then (call $proc_exit (local.get $rc))))
          (i32.store (i32.const 0) (i32.const 100))
          (i32.store (i32.const 4) (i32.const 1))
          (call $proc_exit (call $fd_write (i32.load (i32.const 300)) (i32.const 0) (i32.const 1) (i32.const 8))))
      )`;
}

async function install(runtime: Runtime, path: string, wat: string): Promise<void> {
  const bytes = await compileWat(`${path.slice(path.lastIndexOf("/") + 1)}.wat`, wat);
  await runtime.filesystem.writeFile(path, bytes, { mode: 0o755 });
  runtime.registerProgram(path, { adapter: "preview1", source: bytes });
}

function fifoRuntime(): Runtime {
  const runtime = createStopRuntime();
  cleanup.push(() => runtime.dispose());
  return runtime;
}

/** Spawn `path`, collecting its stdout. */
function spawnCollecting(runtime: Runtime, path: string, stdin?: ReadableStream<Uint8Array>) {
  let output = "";
  const handle = runtime.spawn(path, [], {
    ...(stdin ? { stdin } : {}),
    stdout: {
      onChunk: (chunk) => {
        output += decoder.decode(chunk);
      },
    },
  });
  return { handle, output: () => output };
}

async function until(probe: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + HANG_CAP_MS;
  while (!probe()) {
    if (performance.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

test(
  "a handled signal ends a parked FIFO open with EINTR",
  async () => {
    const runtime = fifoRuntime();
    await install(runtime, "/bin/reader", readerWat("fifo-eintr", "plain", true));
    const reader = spawnCollecting(runtime, "/bin/reader");
    await until(() => reader.output().includes("opening"), "the reader to open");
    // A signal that lands before the open parks only runs the handler; keep sending until one
    // lands during it.
    let exited = false;
    const result = reader.handle.result.finally(() => (exited = true));
    while (!exited) {
      await reader.handle.signal(Signal.SIGUSR1).catch(() => {});
      await Bun.sleep(50);
    }
    expect((await result).exit).toEqual({ kind: "exited", code: 0, status: 0 });
    expect(reader.output()).toContain("E\n");
  },
  HANG_CAP_MS * 3,
);

test(
  "under SA_RESTART a handled signal restarts a parked FIFO open, which then meets its writer",
  async () => {
    const runtime = fifoRuntime();
    await install(runtime, "/bin/reader", readerWat("fifo-restart", "restart", false));
    await install(runtime, "/bin/writer", writerWat("fifo-restart"));
    const reader = spawnCollecting(runtime, "/bin/reader");
    await until(() => reader.output().includes("opening"), "the reader to open");
    await Bun.sleep(50);
    await reader.handle.signal(Signal.SIGUSR1);
    // The handler runs while the open is parked, before any writer exists.
    await until(() => reader.output().includes("H"), "the handler to run during the open");
    const writer = spawnCollecting(runtime, "/bin/writer");
    expect((await writer.handle.result).exit).toEqual({ kind: "exited", code: 0, status: 0 });
    expect((await reader.handle.result).exit).toEqual({ kind: "exited", code: 0, status: 0 });
    expect(reader.output()).toEndWith("x");
  },
  HANG_CAP_MS * 3,
);

test(
  "a job stop stops a process whose FIFO open is parked, and SIGCONT opens it again",
  async () => {
    const runtime = fifoRuntime();
    await install(runtime, "/bin/reader", readerWat("fifo-stop", "none", false));
    await install(runtime, "/bin/writer", writerWat("fifo-stop"));
    const spawnJson = JSON.stringify({
      executable: "/bin/reader",
      argv: ["/bin/reader"],
      env: {},
      cwd: "/",
      job: -1,
      pgroup: 0,
      fds: [{ parent: 1, child: 1 }],
    });
    const stopped = WaitIdOptions.WSTOPPED | WaitIdOptions.WNOHANG;
    const continued = WaitIdOptions.WCONTINUED | WaitIdOptions.WNOHANG;
    // The parent spawns the reader, then on stdin "1" stops it and waits for the stop (`S`), and
    // on "2" continues it and waits for the continue (`C`). It exits with the reader's status.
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
        (data (i32.const 512) "${watBytes(spawnJson)}")
        (data (i32.const 16) "SC")
        (func $read_cmd (result i32)
          (i32.store (i32.const 0) (i32.const 32))
          (i32.store (i32.const 4) (i32.const 1))
          (if (call $fd_read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8))
            (then (call $proc_exit (i32.const 90))))
          (i32.load8_u (i32.const 32)))
        (func $emit (param $offset i32)
          (i32.store (i32.const 0) (local.get $offset))
          (i32.store (i32.const 4) (i32.const 1))
          (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8))))
        (func $await_child (param $child i32) (param $event i32) (param $flags i32) (param $code i32)
          (i32.store (i32.const 200) (local.get $event))
          (i32.store (i32.const 204) (local.get $child))
          (i64.store (i32.const 208) (i64.const 1))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1))
            (then (call $proc_exit (local.get $code))))
          (if (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $child) (local.get $flags) (i32.const ${WAITID_OUT}))
            (then (call $proc_exit (i32.add (local.get $code) (i32.const 1))))))
        (func (export "_start")
          (local $child i32)
          (local.set $child (call $spawn (i32.const 512) (i32.const ${spawnJson.length})))
          (if (i32.le_s (local.get $child) (i32.const 0)) (then (call $proc_exit (i32.const 10))))
          (if (i32.ne (call $read_cmd) (i32.const 49)) (then (call $proc_exit (i32.const 11))))
          (if (call $kill (local.get $child) (i32.const ${Signal.SIGSTOP})) (then (call $proc_exit (i32.const 12))))
          (call $await_child (local.get $child) (i32.const ${PollKind.CHILD_STOP}) (i32.const ${stopped}) (i32.const 20))
          (call $emit (i32.const 16))
          (if (i32.ne (call $read_cmd) (i32.const 50)) (then (call $proc_exit (i32.const 13))))
          (if (call $kill (local.get $child) (i32.const ${Signal.SIGCONT})) (then (call $proc_exit (i32.const 14))))
          (call $await_child (local.get $child) (i32.const ${PollKind.CHILD_CONTINUE}) (i32.const ${continued}) (i32.const 30))
          (call $emit (i32.const 17))
          (call $await_child (local.get $child) (i32.const ${PollKind.CHILD_EXIT}) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 40))
          (call $proc_exit (i32.load (i32.const ${WAITID_OUT + 8}))))
      )`;
    await install(runtime, "/bin/parent", parentWat);
    let commands!: ReadableStreamDefaultController<Uint8Array>;
    const stdin = new ReadableStream<Uint8Array>({
      start: (controller) => (commands = controller),
    });
    const parent = spawnCollecting(runtime, "/bin/parent", stdin);
    await until(() => parent.output().includes("opening"), "the reader to open");
    await Bun.sleep(50);
    // The stop reaches the parked open: the parent sees the reader stopped.
    commands.enqueue(encoder.encode("1"));
    await until(() => parent.output().includes("S"), "the reader to stop while its open is parked");
    commands.enqueue(encoder.encode("2"));
    await until(() => parent.output().includes("C"), "the reader to continue");
    // The open runs again once the reader continues, and meets the writer.
    const writer = spawnCollecting(runtime, "/bin/writer");
    expect((await writer.handle.result).exit).toEqual({ kind: "exited", code: 0, status: 0 });
    expect((await parent.handle.result).exit).toEqual({ kind: "exited", code: 0, status: 0 });
    expect(parent.output()).toEndWith("x");
  },
  HANG_CAP_MS * 3,
);

test(
  "a FIFO write with no reader left raises SIGPIPE, which ends the writer by default",
  async () => {
    const runtime = fifoRuntime();
    const name = "fifo-pipe";
    // Opens a nonblocking reader alone, then a writer that finds it, closes the reader and writes.
    const wat = `
      (module
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
        (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_fs" "path_mkfifo" (func $mkfifo (param i32 i32 i32 i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 100) "x")
        (data (i32.const 200) "${watBytes(name)}")
        (func $open (param $rights i64) (param $fdflags i32) (result i32)
          (if (call $path_open (i32.const ${ROOT_FD}) (i32.const 0) (i32.const 200) (i32.const ${name.length})
                (i32.const 0) (local.get $rights) (i64.const 0) (local.get $fdflags) (i32.const 300))
            (then (call $proc_exit (i32.const 3))))
          (i32.load (i32.const 300)))
        (func (export "_start")
          (local $reader i32) (local $writer i32)
          (if (call $mkfifo (i32.const ${ROOT_FD}) (i32.const 200) (i32.const ${name.length}) (i32.const ${FIFO_MODE}))
            (then (call $proc_exit (i32.const 2))))
          (local.set $reader (call $open (i64.const ${RIGHT_FD_READ}) (i32.const ${FDFLAG_NONBLOCK})))
          (local.set $writer (call $open (i64.const ${RIGHT_FD_WRITE}) (i32.const 0)))
          (drop (call $fd_close (local.get $reader)))
          (i32.store (i32.const 0) (i32.const 100))
          (i32.store (i32.const 4) (i32.const 1))
          (drop (call $fd_write (local.get $writer) (i32.const 0) (i32.const 1) (i32.const 8)))
          (call $proc_exit (i32.const 4)))
      )`;
    await install(runtime, "/bin/orphan-writer", wat);
    const writer = spawnCollecting(runtime, "/bin/orphan-writer");
    expect((await writer.handle.result).exit).toMatchObject({
      kind: "signaled",
      code: Signal.SIGPIPE,
    });
  },
  HANG_CAP_MS * 3,
);
