import wabt from "wabt";

/** Executable paths the spawn-latency guests use. */
export const SPAWN_LATENCY_CHILD = "/bin/spawn-latency-true";
export const SPAWN_LATENCY_CHAIN = "/bin/spawn-latency-exec";
export const SPAWN_LATENCY_PARENT = "/bin/spawn-latency";
/** With `entry`, every child appends its wall-clock entry time (u64 ns) here. */
export const SPAWN_LATENCY_ENTRY_LOG = "/spawn-latency-entry.log";
/** Bytes per spawn the parent writes: spawn return, reaped exit and, with `entry`, wall start. */
export function spawnLatencySlot(entry: boolean): number {
  return entry ? 24 : 16;
}

/**
 * - `none`: the child inherits no descriptors.
 * - `file`: the child's stdout is a VFS file the parent opened.
 * - `exec`: as `none`, while a sibling job execs itself once per spawn. The chain appends the
 *   wall-clock time of every exec it completes to a log, and the run fails unless at least one
 *   lands strictly between the timed loop's first and last spawn.
 * - `pipe-cold`: each spawn's stdout is the write end of a pipe created just before it.
 * - `pipe-steady`: every spawn's stdout is the write end of one pipe created before the loop.
 * - `raw-file`: warmed raw VFS `.wasm` child (unregistered; runs via built-in Preview 1 launcher).
 * - `pipeline`: 2-stage piped spawn (`stage1 | stage2`) per iteration.
 */
export type SpawnLatencyWorkload =
  | "none"
  | "file"
  | "exec"
  | "pipe-cold"
  | "pipe-steady"
  | "raw-file"
  | "pipeline";
export const SPAWN_LATENCY_WORKLOADS: readonly SpawnLatencyWorkload[] = [
  "none",
  "file",
  "exec",
  "pipe-cold",
  "pipe-steady",
  "raw-file",
  "pipeline",
];

/** The parent's first `path_open` under the `/` preopen (fd 3) returns fd 4. */
const FILE_FD = 4;
const FILE_PATH = "spawn-latency.out";
/** With only the `/` preopen open, a new pipe's ends are fds 4 and 5. */
const PIPE_READ_FD = 4;
const PIPE_WRITE_FD = 5;
const CHAIN_LOG = "spawn-latency-chain.log";
/** Wall-clock times (u64 ns) of the first and last timed spawn, and the chain log's reads. */
const WINDOW_AT = 4096;
const RESULTS = 8192;

function request(executable: string, argv: readonly string[], fds: readonly object[]): string {
  return JSON.stringify({ executable, argv, env: {}, cwd: "/", job: -1, fds });
}

function data(value: string): string {
  return Array.from(
    new TextEncoder().encode(value),
    (byte) => "\\" + byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Exit with `code` so a failed run names the step that failed. */
function fail(code: number): string {
  return `(then (call $exit (i32.const ${code})) unreachable)`;
}

/** Wait for `pid`'s job; unless it exited 0, exit 100 plus the code the job reported. */
function waitFor(pid: string): string {
  return `(loop $wait
        (br_if $wait (i32.eq
          (call $wait_job (call $job_of ${pid}) (i32.const 0) (i32.const 16))
          (i32.const -27))))
      (if (i64.ne (i64.load (i32.const 16)) (i64.const 0))
        (then (call $exit (i32.add (i32.const 100) (i32.wrap_i64 (i64.shr_u (i64.load (i32.const 16)) (i64.const 32)))))
          unreachable))`;
}

/**
 * Reads the chain's log of exec times and fails unless one lies strictly inside the timed
 * window. The log is at most `count` u64s; it is read into the scratch area past the window.
 */
function checkWindow(logAt: number): string {
  const buffer = WINDOW_AT + 64;
  return `
    (if (call $path_open (i32.const 3) (i32.const 0) (i32.const ${logAt})
      (i32.const ${CHAIN_LOG.length}) (i32.const 0) (i64.const 0x1fffffff) (i64.const 0x1fffffff)
      (i32.const 0) (i32.const 48)) ${fail(19)})
    (local.set $log (i32.load (i32.const 48)))
    (i32.store (i32.const 32) (i32.const ${buffer}))
    (i32.store (i32.const 36) (i32.const ${RESULTS - buffer}))
    (if (call $read (local.get $log) (i32.const 32) (i32.const 1) (i32.const 40)) ${fail(20)})
    (drop (call $close (local.get $log)))
    (local.set $at (i32.const ${buffer}))
    (block $inside
      (loop $scan
        (br_if $inside (i32.and
          (i64.gt_u (i64.load (local.get $at)) (i64.load (i32.const ${WINDOW_AT})))
          (i64.lt_u (i64.load (local.get $at)) (i64.load (i32.const ${WINDOW_AT + 8})))))
        (local.set $at (i32.add (local.get $at) (i32.const 8)))
        (br_if $scan (i32.lt_u (local.get $at)
          (i32.add (i32.const ${buffer}) (i32.load (i32.const 40))))))
      (call $exit (i32.const 21))
      unreachable)`;
}

/** The parent fd the child's stdout inherits: the log file, the pipe, or none. */
function childStdout(workload: SpawnLatencyWorkload, piped: boolean) {
  if (workload === "file") return [{ parent: FILE_FD, child: 1 }];
  if (piped || workload === "pipeline") return [{ parent: PIPE_WRITE_FD, child: 1 }];
  return [];
}

/** With `entry`, the child also keeps the `/` preopen to log its entry time. */
function entryFds(entry: boolean) {
  return entry ? [{ parent: 3, child: 3 }] : [];
}

/**
 * The parent spawns the child `count` times through `runtime_proc.spawn` and waits for each
 * child's job. For every spawn it records two u64 nanosecond spans, spawn return and spawn to
 * reaped exit, then writes the `count * 16` bytes to stdout.
 */
function parentWat(count: number, workload: SpawnLatencyWorkload, entry: boolean): string {
  const piped = workload === "pipe-cold" || workload === "pipe-steady";
  const isPipeline = workload === "pipeline";
  const slot = spawnLatencySlot(entry);
  const fds = childStdout(workload, piped).concat(entryFds(entry));
  const child = request(SPAWN_LATENCY_CHILD, [SPAWN_LATENCY_CHILD], fds);
  // The chain keeps the `/` preopen so it can log each exec.
  const chain = request(SPAWN_LATENCY_CHAIN, [SPAWN_LATENCY_CHAIN], [{ parent: 3, child: 3 }]);
  const stage2 = request(
    SPAWN_LATENCY_CHILD,
    [SPAWN_LATENCY_CHILD],
    [{ parent: PIPE_READ_FD, child: 0 }].concat(entryFds(entry)),
  );
  const chainAt = 64 + child.length;
  const pathAt = chainAt + chain.length;
  const logAt = pathAt + FILE_PATH.length;
  const stage2At = logAt + CHAIN_LOG.length;
  const pages = Math.ceil((RESULTS + count * slot) / 65536) + 1;
  const open =
    workload !== "file"
      ? ""
      : `(if (call $path_open (i32.const 3) (i32.const 0) (i32.const ${pathAt})
          (i32.const ${FILE_PATH.length}) (i32.const 9) (i64.const 0x1fffffff) (i64.const 0x1fffffff)
          (i32.const 0) (i32.const 48)) ${fail(11)})
    (if (i32.ne (i32.load (i32.const 48)) (i32.const ${FILE_FD})) ${fail(12)})`;
  const startChain =
    workload !== "exec"
      ? ""
      : `(local.set $chain (call $spawn (i32.const ${chainAt}) (i32.const ${chain.length})))
    (if (i32.le_s (local.get $chain) (i32.const 0)) ${fail(13)})`;
  const joinChain = workload !== "exec" ? "" : waitFor("(local.get $chain)") + checkWindow(logAt);
  const openPipe = `(if (call $pipe (i32.const 48)) ${fail(16)})
    (if (i32.ne (i32.load (i32.const 48)) (i32.const ${PIPE_READ_FD})) ${fail(17)})
    (if (i32.ne (i32.load (i32.const 52)) (i32.const ${PIPE_WRITE_FD})) ${fail(18)})`;
  const closePipe = `(drop (call $close (i32.const ${PIPE_READ_FD})))
      (drop (call $close (i32.const ${PIPE_WRITE_FD})))`;
  const beforeLoop = workload === "pipe-steady" ? openPipe : "";
  const beforeSpawn = workload === "pipe-cold" || isPipeline ? openPipe : "";
  const spawnStage2 = !isPipeline
    ? ""
    : `(local.set $pid2 (call $spawn (i32.const ${stage2At}) (i32.const ${stage2.length})))
      (if (i32.le_s (local.get $pid2) (i32.const 0)) ${fail(15)})`;
  const waitStage2 = !isPipeline ? "" : waitFor("(local.get $pid2)");
  const afterSpawn = workload === "pipe-cold" || isPipeline ? closePipe : "";
  const stamp =
    workload !== "exec"
      ? ""
      : `(if (i32.eqz (local.get $index)) (then (i64.store (i32.const ${WINDOW_AT}) (call $wall))))
      (i64.store (i32.const ${WINDOW_AT + 8}) (call $wall))`;
  return `(module
  (import "wasi_snapshot_preview1" "clock_time_get"
    (func $clock (param i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open"
    (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
  (import "runtime_proc" "job_of" (func $job_of (param i32) (result i32)))
  (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
  (memory (export "memory") ${pages} ${pages})
  (data (i32.const 64) "${data(child)}")
  (data (i32.const ${chainAt}) "${data(chain)}")
  (data (i32.const ${pathAt}) "${data(FILE_PATH)}")
  (data (i32.const ${logAt}) "${data(CHAIN_LOG)}")
  (data (i32.const ${stage2At}) "${data(stage2)}")
  (func $wall (result i64)
    (if (call $clock (i32.const 0) (i64.const 1) (i32.const 0)) (then unreachable))
    (i64.load (i32.const 0)))
  (func $now (result i64)
    (if (call $clock (i32.const 1) (i64.const 1) (i32.const 0)) (then unreachable))
    (i64.load (i32.const 0)))
  (func (export "_start")
    (local $index i32) (local $pid i32) (local $pid2 i32) (local $start i64) (local $slot i32)
    (local $ptr i32) (local $left i32) (local $chain i32) (local $log i32) (local $at i32)
    ${open}
    ${startChain}
    ${beforeLoop}
    (loop $spawns
      ${beforeSpawn}
      ${stamp}
      ${entry ? "(i64.store offset=16 (i32.add (i32.const " + RESULTS + ") (i32.mul (local.get $index) (i32.const " + slot + "))) (call $wall))" : ""}
      (local.set $start (call $now))
      (local.set $pid (call $spawn (i32.const 64) (i32.const ${child.length})))
      (if (i32.le_s (local.get $pid) (i32.const 0)) ${fail(14)})
      ${spawnStage2}
      ${afterSpawn}
      (local.set $slot (i32.add (i32.const ${RESULTS}) (i32.mul (local.get $index) (i32.const ${slot}))))
      (i64.store (local.get $slot) (i64.sub (call $now) (local.get $start)))
      ${waitFor("(local.get $pid)")}
      ${waitStage2}
      (i64.store offset=8 (local.get $slot) (i64.sub (call $now) (local.get $start)))
      (local.set $index (i32.add (local.get $index) (i32.const 1)))
      (br_if $spawns (i32.lt_u (local.get $index) (i32.const ${count}))))
    ${joinChain}
    (local.set $ptr (i32.const ${RESULTS}))
    (local.set $left (i32.const ${count * slot}))
    (loop $emit
      (i32.store (i32.const 32) (local.get $ptr))
      (i32.store (i32.const 36) (local.get $left))
      (if (call $write (i32.const 1) (i32.const 32) (i32.const 1) (i32.const 40))
        (then unreachable))
      (local.set $ptr (i32.add (local.get $ptr) (i32.load (i32.const 40))))
      (local.set $left (i32.sub (local.get $left) (i32.load (i32.const 40))))
      (br_if $emit (local.get $left)))))`;
}

/**
 * Execs itself until its argv holds `count` entries, one more on each exec, then exits 0. The
 * table at 1024 holds each request's (pointer, length), indexed by the current argc.
 */
function chainWat(count: number): string {
  const table = 1024;
  let at = table + (count + 1) * 8;
  const segments: string[] = [];
  const entries: string[] = [];
  for (let argc = 1; argc < count; argc++) {
    const argv = [SPAWN_LATENCY_CHAIN].concat(Array.from({ length: argc }, () => "x"));
    const body = JSON.stringify({
      executable: SPAWN_LATENCY_CHAIN,
      argv,
      env: {},
      cwd: "/",
      fds: [{ parent: 3, child: 3 }],
    });
    segments.push(`(data (i32.const ${at}) "${data(body)}")`);
    entries.push(`(i32.store (i32.const ${table + argc * 8}) (i32.const ${at}))
    (i32.store (i32.const ${table + argc * 8 + 4}) (i32.const ${body.length}))`);
    at += body.length;
  }
  const logAt = at;
  at += CHAIN_LOG.length;
  const pages = Math.ceil(at / 65536) + 1;
  return `(module
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $args (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "clock_time_get"
    (func $clock (param i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open"
    (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
  (memory (export "memory") ${pages} ${pages})
  ${segments.join("\n  ")}
  (data (i32.const ${logAt}) "${data(CHAIN_LOG)}")
  (func (export "_start")
    (local $argc i32)
    ;; Log this incarnation's wall-clock start: creat, append.
    (if (call $path_open (i32.const 3) (i32.const 0) (i32.const ${logAt})
      (i32.const ${CHAIN_LOG.length}) (i32.const 1) (i64.const 0x1fffffff) (i64.const 0x1fffffff)
      (i32.const 1) (i32.const 16)) ${fail(31)})
    (if (call $clock (i32.const 0) (i64.const 1) (i32.const 24)) ${fail(32)})
    (i32.store (i32.const 32) (i32.const 24))
    (i32.store (i32.const 36) (i32.const 8))
    (if (call $write (i32.load (i32.const 16)) (i32.const 32) (i32.const 1) (i32.const 40))
      ${fail(33)})
    (drop (call $close (i32.load (i32.const 16))))
    (if (call $args (i32.const 0) (i32.const 4)) (then unreachable))
    (local.set $argc (i32.load (i32.const 0)))
    (if (i32.ge_u (local.get $argc) (i32.const ${count})) (then return))
    ${entries.join("\n    ")}
    (call $exit (i32.sub (i32.const 50) (call $exec
      (i32.load (i32.add (i32.const ${table}) (i32.mul (local.get $argc) (i32.const 8))))
      (i32.load (i32.add (i32.const ${table + 4}) (i32.mul (local.get $argc) (i32.const 8)))))))
    unreachable))`;
}

const childWat = `(module (memory (export "memory") 1 1) (func (export "_start")))`;

/** Appends its wall-clock entry time to the entry log through the `/` preopen, then returns. */
const entryLog = SPAWN_LATENCY_ENTRY_LOG.slice(1);
const entryChildWat = `(module
  (import "wasi_snapshot_preview1" "clock_time_get"
    (func $clock (param i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open"
    (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (memory (export "memory") 1 1)
  (data (i32.const 64) "${data(entryLog)}")
  (func (export "_start")
    (if (call $clock (i32.const 0) (i64.const 1) (i32.const 24)) (then unreachable))
    (if (call $path_open (i32.const 3) (i32.const 0) (i32.const 64)
      (i32.const ${entryLog.length}) (i32.const 1) (i64.const 0x1fffffff) (i64.const 0x1fffffff)
      (i32.const 1) (i32.const 16)) (then unreachable))
    (i32.store (i32.const 32) (i32.const 24))
    (i32.store (i32.const 36) (i32.const 8))
    (if (call $write (i32.load (i32.const 16)) (i32.const 32) (i32.const 1) (i32.const 40))
      (then unreachable))
    (drop (call $close (i32.load (i32.const 16))))))`;

export interface SpawnLatencyGuests {
  readonly parent: Uint8Array<ArrayBuffer>;
  readonly child: Uint8Array<ArrayBuffer>;
  readonly chain: Uint8Array<ArrayBuffer>;
}

export async function compileSpawnLatencyGuests(
  count: number,
  workload: SpawnLatencyWorkload,
  entry = false,
): Promise<SpawnLatencyGuests> {
  const compiler = await wabt();
  const binary = (name: string, wat: string) => {
    const module = compiler.parseWat(name, wat);
    try {
      return new Uint8Array(module.toBinary({}).buffer);
    } finally {
      module.destroy();
    }
  };
  return {
    parent: binary("parent", parentWat(count, workload, entry)),
    child: binary("child", entry ? entryChildWat : childWat),
    chain: binary("chain", chainWat(count)),
  };
}
