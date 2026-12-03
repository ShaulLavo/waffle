import wabt from "wabt";

/** Executable paths the spawn-latency guests use. */
export const SPAWN_LATENCY_CHILD = "/bin/spawn-latency-true";
export const SPAWN_LATENCY_PARENT = "/bin/spawn-latency";

/** The child's spawn request; `pgroup` asks for POSIX_SPAWN_SETPGROUP into a new group. */
function spawnRequest(pgroup: boolean): string {
  return JSON.stringify(
    Object.assign(
      {
        executable: SPAWN_LATENCY_CHILD,
        argv: [SPAWN_LATENCY_CHILD],
        env: {},
        cwd: "/",
        job: -1,
        fds: [],
      },
      pgroup ? { pgroup: 0 } : {},
    ),
  );
}

function data(value: string): string {
  return Array.from(
    new TextEncoder().encode(value),
    (byte) => "\\" + byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * The parent spawns the child `count` times through `runtime_proc.spawn` and waits for each
 * child's job. For every spawn it records two u64 nanosecond spans, spawn return and spawn to
 * reaped exit, then writes the `count * 16` bytes to stdout.
 */
function parentWat(count: number, request: string): string {
  const results = 4096;
  const pages = Math.ceil((results + count * 16) / 65536) + 1;
  return `(module
  (import "wasi_snapshot_preview1" "clock_time_get"
    (func $clock (param i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
  (import "runtime_proc" "job_of" (func $job_of (param i32) (result i32)))
  (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
  (memory (export "memory") ${pages} ${pages})
  (data (i32.const 64) "${data(request)}")
  (func $now (result i64)
    (if (call $clock (i32.const 1) (i64.const 1) (i32.const 0)) (then unreachable))
    (i64.load (i32.const 0)))
  (func (export "_start")
    (local $index i32) (local $pid i32) (local $start i64) (local $slot i32)
    (local $ptr i32) (local $left i32)
    (loop $spawns
      (local.set $start (call $now))
      (local.set $pid (call $spawn (i32.const 64) (i32.const ${request.length})))
      (if (i32.le_s (local.get $pid) (i32.const 0)) (then unreachable))
      (local.set $slot (i32.add (i32.const ${results}) (i32.mul (local.get $index) (i32.const 16))))
      (i64.store (local.get $slot) (i64.sub (call $now) (local.get $start)))
      (loop $wait
        (br_if $wait (i32.eq
          (call $wait_job (call $job_of (local.get $pid)) (i32.const 0) (i32.const 16))
          (i32.const -27))))
      (i64.store offset=8 (local.get $slot) (i64.sub (call $now) (local.get $start)))
      (local.set $index (i32.add (local.get $index) (i32.const 1)))
      (br_if $spawns (i32.lt_u (local.get $index) (i32.const ${count}))))
    (local.set $ptr (i32.const ${results}))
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

const childWat = `(module (memory (export "memory") 1 1) (func (export "_start")))`;

export async function compileSpawnLatencyGuests(
  count: number,
  pgroup = false,
): Promise<{ parent: Uint8Array<ArrayBuffer>; child: Uint8Array<ArrayBuffer> }> {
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
    parent: binary("parent", parentWat(count, spawnRequest(pgroup))),
    child: binary("child", childWat),
  };
}
