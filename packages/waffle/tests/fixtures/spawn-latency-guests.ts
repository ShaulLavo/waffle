import wabt from "wabt";

/** Executable paths the spawn-latency guests use. */
export const SPAWN_LATENCY_CHILD = "/bin/spawn-latency-true";
export const SPAWN_LATENCY_CHAIN = "/bin/spawn-latency-exec";
export const SPAWN_LATENCY_PARENT = "/bin/spawn-latency";

/**
 * - `none`: the child inherits no descriptors.
 * - `file`: the child's stdout is a VFS file the parent opened.
 * - `exec`: as `none`, while a sibling job execs itself once per spawn.
 */
export type SpawnLatencyWorkload = "none" | "file" | "exec";
export const SPAWN_LATENCY_WORKLOADS: readonly SpawnLatencyWorkload[] = ["none", "file", "exec"];

/** The parent's first `path_open` under the `/` preopen (fd 3) returns fd 4. */
const FILE_FD = 4;
const FILE_PATH = "spawn-latency.out";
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

/** Wait for `pid`'s job and trap unless it exited 0. */
/** Exit with `code` so a failed run names the step that failed. */
function fail(code: number): string {
  return `(then (call $exit (i32.const ${code})) unreachable)`;
}

function waitFor(pid: string): string {
  return `(loop $wait
        (br_if $wait (i32.eq
          (call $wait_job (call $job_of ${pid}) (i32.const 0) (i32.const 16))
          (i32.const -27))))
      (if (i64.ne (i64.load (i32.const 16)) (i64.const 0)) ${fail(10)})`;
}

/**
 * The parent spawns the child `count` times through `runtime_proc.spawn` and waits for each
 * child's job. For every spawn it records two u64 nanosecond spans, spawn return and spawn to
 * reaped exit, then writes the `count * 16` bytes to stdout.
 */
function parentWat(count: number, workload: SpawnLatencyWorkload): string {
  const fds = workload === "file" ? [{ parent: FILE_FD, child: 1 }] : [];
  const child = request(SPAWN_LATENCY_CHILD, [SPAWN_LATENCY_CHILD], fds);
  const chain = request(SPAWN_LATENCY_CHAIN, [SPAWN_LATENCY_CHAIN], []);
  const chainAt = 64 + child.length;
  const pathAt = chainAt + chain.length;
  const pages = Math.ceil((RESULTS + count * 16) / 65536) + 1;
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
  const joinChain = workload !== "exec" ? "" : waitFor("(local.get $chain)");
  return `(module
  (import "wasi_snapshot_preview1" "clock_time_get"
    (func $clock (param i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open"
    (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
  (import "runtime_proc" "job_of" (func $job_of (param i32) (result i32)))
  (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
  (memory (export "memory") ${pages} ${pages})
  (data (i32.const 64) "${data(child)}")
  (data (i32.const ${chainAt}) "${data(chain)}")
  (data (i32.const ${pathAt}) "${data(FILE_PATH)}")
  (func $now (result i64)
    (if (call $clock (i32.const 1) (i64.const 1) (i32.const 0)) (then unreachable))
    (i64.load (i32.const 0)))
  (func (export "_start")
    (local $index i32) (local $pid i32) (local $start i64) (local $slot i32)
    (local $ptr i32) (local $left i32) (local $chain i32)
    ${open}
    ${startChain}
    (loop $spawns
      (local.set $start (call $now))
      (local.set $pid (call $spawn (i32.const 64) (i32.const ${child.length})))
      (if (i32.le_s (local.get $pid) (i32.const 0)) ${fail(14)})
      (local.set $slot (i32.add (i32.const ${RESULTS}) (i32.mul (local.get $index) (i32.const 16))))
      (i64.store (local.get $slot) (i64.sub (call $now) (local.get $start)))
      ${waitFor("(local.get $pid)")}
      (i64.store offset=8 (local.get $slot) (i64.sub (call $now) (local.get $start)))
      (local.set $index (i32.add (local.get $index) (i32.const 1)))
      (br_if $spawns (i32.lt_u (local.get $index) (i32.const ${count}))))
    ${joinChain}
    (local.set $ptr (i32.const ${RESULTS}))
    (local.set $left (i32.const ${count * 16}))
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
      fds: [],
    });
    segments.push(`(data (i32.const ${at}) "${data(body)}")`);
    entries.push(`(i32.store (i32.const ${table + argc * 8}) (i32.const ${at}))
    (i32.store (i32.const ${table + argc * 8 + 4}) (i32.const ${body.length}))`);
    at += body.length;
  }
  const pages = Math.ceil(at / 65536) + 1;
  return `(module
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $args (param i32 i32) (result i32)))
  (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
  (memory (export "memory") ${pages} ${pages})
  ${segments.join("\n  ")}
  (func (export "_start")
    (local $argc i32)
    (if (call $args (i32.const 0) (i32.const 4)) (then unreachable))
    (local.set $argc (i32.load (i32.const 0)))
    (if (i32.ge_u (local.get $argc) (i32.const ${count})) (then return))
    ${entries.join("\n    ")}
    (drop (call $exec
      (i32.load (i32.add (i32.const ${table}) (i32.mul (local.get $argc) (i32.const 8))))
      (i32.load (i32.add (i32.const ${table + 4}) (i32.mul (local.get $argc) (i32.const 8))))))
    unreachable))`;
}

const childWat = `(module (memory (export "memory") 1 1) (func (export "_start")))`;

export interface SpawnLatencyGuests {
  readonly parent: Uint8Array<ArrayBuffer>;
  readonly child: Uint8Array<ArrayBuffer>;
  readonly chain: Uint8Array<ArrayBuffer>;
}

export async function compileSpawnLatencyGuests(
  count: number,
  workload: SpawnLatencyWorkload,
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
    parent: binary("parent", parentWat(count, workload)),
    child: binary("child", childWat),
    chain: binary("chain", chainWat(count)),
  };
}
