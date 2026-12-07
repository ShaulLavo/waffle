import wabt from "wabt";

import type { ProcessGroupGuests } from "./process-groups-e2e.js";
import { PG } from "./process-groups-paths.js";

/** WAT sources for the programs in ./process-groups-paths.ts, compiled on the host. */
const SIGTERM = 15;
const SIGKILL = 9;
const OUT = 32768;
const JSON_BASE = 1024;
const SPAWN_BUFFER = 8192;

function data(value: string): string {
  return Array.from(
    new TextEncoder().encode(value),
    (byte) => "\\" + byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Exec requests carry no job: the process keeps its own. */
function execRequest(executable: string): string {
  return JSON.stringify({ executable, argv: [executable], env: {}, cwd: "/", fds: [] });
}

function request(executable: string, extra: Record<string, unknown> = {}, stdio = false): string {
  const fds = stdio
    ? [
        { parent: 1, child: 1 },
        { parent: 2, child: 2 },
      ]
    : [];
  return JSON.stringify(
    Object.assign({ executable, argv: [executable], env: {}, cwd: "/", job: -1, fds }, extra),
  );
}

/** String constants placed at fixed addresses; `ref(name)` gives `ptr len` operands. */
class Strings {
  private next = JSON_BASE;
  readonly segments: string[] = [];
  private readonly at = new Map<string, { ptr: number; length: number }>();
  add(name: string, value: string): this {
    const length = new TextEncoder().encode(value).byteLength;
    this.at.set(name, { ptr: this.next, length });
    this.segments.push(`(data (i32.const ${this.next}) "${data(value)}")`);
    this.next += length + 8;
    if (this.next >= SPAWN_BUFFER) throw new RangeError("guest strings overflow");
    return this;
  }
  ref(name: string): string {
    const found = this.at.get(name);
    if (!found) throw new Error(`unknown guest string ${name}`);
    return `(i32.const ${found.ptr}) (i32.const ${found.length})`;
  }
}

const imports = `
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "runtime_proc" "process_id" (func $self (result i32)))
  (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
  (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
  (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
  (import "runtime_proc" "job_of" (func $job_of (param i32) (result i32)))
  (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
  (import "runtime_proc" "setpgid" (func $setpgid (param i32 i32) (result i32)))
  (import "runtime_proc" "setsid" (func $setsid (result i32)))
  (import "runtime_proc" "getpgid" (func $getpgid (param i32) (result i32)))
  (import "runtime_proc" "getsid" (func $getsid (param i32) (result i32)))
  (import "runtime_proc" "kill_group" (func $kill_group (param i32 i32) (result i32)))`;

/** Shared helpers: record, emit, marker, pipe read/write, wait-for-status and spawn-into-group. */
const helpers = `
  (global $out (mut i32) (i32.const ${OUT}))
  (func $rec (param $value i32)
    (i32.store (global.get $out) (local.get $value))
    (global.set $out (i32.add (global.get $out) (i32.const 4))))
  (func $read_all (param $fd i32) (param $ptr i32) (param $left i32)
    (block $done (loop $more
      (br_if $done (i32.eqz (local.get $left)))
      (i32.store (i32.const 16) (local.get $ptr))
      (i32.store (i32.const 20) (local.get $left))
      (if (call $fd_read (local.get $fd) (i32.const 16) (i32.const 1) (i32.const 24))
        (then unreachable))
      (if (i32.eqz (i32.load (i32.const 24))) (then unreachable))
      (local.set $ptr (i32.add (local.get $ptr) (i32.load (i32.const 24))))
      (local.set $left (i32.sub (local.get $left) (i32.load (i32.const 24))))
      (br $more))))
  (func $write_all (param $fd i32) (param $ptr i32) (param $left i32)
    (block $done (loop $more
      (br_if $done (i32.eqz (local.get $left)))
      (i32.store (i32.const 16) (local.get $ptr))
      (i32.store (i32.const 20) (local.get $left))
      (if (call $fd_write (local.get $fd) (i32.const 16) (i32.const 1) (i32.const 24))
        (then unreachable))
      (local.set $ptr (i32.add (local.get $ptr) (i32.load (i32.const 24))))
      (local.set $left (i32.sub (local.get $left) (i32.load (i32.const 24))))
      (br $more))))
  (func $emit
    (call $write_all (i32.const 1) (i32.const ${OUT}) (i32.sub (global.get $out) (i32.const ${OUT}))))
  (func $marker
    (i32.store8 (i32.const 40) (i32.const 33))
    (call $write_all (i32.const 2) (i32.const 40) (i32.const 1)))
  ;; kind * 1000 + code for the child's job, or the negative errno of the wait.
  (func $wait (param $pid i32) (result i32) (local $job i32) (local $result i32)
    (local.set $job (call $job_of (local.get $pid)))
    (if (i32.lt_s (local.get $job) (i32.const 0)) (then (return (local.get $job))))
    (loop $again
      (local.set $result (call $wait_job (local.get $job) (i32.const 0) (i32.const 0)))
      (br_if $again (i32.eq (local.get $result) (i32.const -27))))
    (if (local.get $result) (then (return (local.get $result))))
    (i32.add (i32.mul (i32.load (i32.const 0)) (i32.const 1000)) (i32.load (i32.const 4))))
  (func $copy (param $to i32) (param $from i32) (param $length i32) (result i32)
    (block $done (loop $more
      (br_if $done (i32.eqz (local.get $length)))
      (i32.store8 (local.get $to) (i32.load8_u (local.get $from)))
      (local.set $to (i32.add (local.get $to) (i32.const 1)))
      (local.set $from (i32.add (local.get $from) (i32.const 1)))
      (local.set $length (i32.sub (local.get $length) (i32.const 1)))
      (br $more)))
    (local.get $to))
  ;; Writes the decimal digits of a positive value and returns the end.
  (func $digits (param $to i32) (param $value i32) (result i32) (local $end i32) (local $scan i32)
    (local.set $scan (local.get $value))
    (local.set $end (local.get $to))
    (loop $count
      (local.set $end (i32.add (local.get $end) (i32.const 1)))
      (local.set $scan (i32.div_u (local.get $scan) (i32.const 10)))
      (br_if $count (local.get $scan)))
    (local.set $scan (local.get $end))
    (loop $write
      (local.set $scan (i32.sub (local.get $scan) (i32.const 1)))
      (i32.store8 (local.get $scan)
        (i32.add (i32.const 48) (i32.rem_u (local.get $value) (i32.const 10))))
      (local.set $value (i32.div_u (local.get $value) (i32.const 10)))
      (br_if $write (i32.gt_u (local.get $scan) (local.get $to))))
    (local.get $end))
  ;; Spawns the request prefix followed by \`<pgid>}\`.
  (func $spawn_into (param $prefix i32) (param $length i32) (param $pgid i32) (result i32)
    (local $end i32)
    (local.set $end (call $copy (i32.const ${SPAWN_BUFFER}) (local.get $prefix) (local.get $length)))
    (local.set $end (call $digits (local.get $end) (local.get $pgid)))
    (i32.store8 (local.get $end) (i32.const 125))
    (call $spawn (i32.const ${SPAWN_BUFFER})
      (i32.sub (i32.add (local.get $end) (i32.const 1)) (i32.const ${SPAWN_BUFFER}))))`;

function program(strings: Strings, body: string, locals = ""): string {
  return `(module${imports}
  (memory (export "memory") 2 2)
  ${strings.segments.join("\n  ")}
  ${helpers}
  (func (export "_start") ${locals}
    ${body}))`;
}

const spinPrefix = (json: string) => json.slice(0, -1) + ',"pgroup":';

const children: Record<string, string> = {
  [PG.spin]: `(module (memory (export "memory") 1 1) (func (export "_start") (loop $spin (br $spin))))`,
  [PG.gatedSpin]: `(module (memory (export "memory") 1 1) (func (export "_start") (loop $spin (br $spin))))`,
  [PG.gatedTrue]: `(module (memory (export "memory") 1 1) (func (export "_start")))`,
};

function scenarios(): Record<string, string> {
  const execOk = new Strings().add("target", execRequest(PG.gatedSpin));
  const execBad = new Strings()
    .add("missing", execRequest("/bin/pg-missing"))
    .add("thread", request(PG.spin, { processKind: "thread" }))
    .add("valid", execRequest(PG.gatedSpin));
  const host = new Strings();
  const attrs = new Strings()
    .add("leader", request(PG.spin, { pgroup: 0 }))
    .add("into", spinPrefix(request(PG.spin)))
    .add("session", request(PG.spin, { setsid: true }))
    .add("both", request(PG.spin, { pgroup: 0, setsid: true }));
  const reserved = new Strings()
    .add("leader", request(PG.spin, { pgroup: 0 }))
    .add("into", spinPrefix(request(PG.gatedTrue)))
    .add("gated", request(PG.gatedSpin, { pgroup: 0 }));
  const execRace = new Strings().add(
    "child",
    request(PG.execOk, { fds: [{ parent: 4, child: 0 }] }),
  );
  const execFail = new Strings().add(
    "child",
    request(PG.execBad, {
      fds: [
        { parent: 4, child: 0 },
        { parent: 7, child: 1 },
      ],
    }),
  );
  const mover = new Strings().add("gated", request(PG.gatedSpin));
  const move = new Strings().add("mover", request(PG.mover, {}, true));
  const threads = new Strings().add("member", request(PG.thread, { processKind: "thread" }, true));
  const thread = new Strings();
  return {
    // Waits on fd 0 (pipe from parent) before calling exec so the parent deterministically
    // completes its pre-commit setpgid before exec-commit can run.
    [PG.execOk]: program(
      execOk,
      `(call $read_all (i32.const 0) (i32.const 48) (i32.const 1))
    (drop (call $exec ${execOk.ref("target")}))
    (call $exit (i32.const 99))`,
    ),
    // Exercises pre-fence exec failures (-ENOENT for missing path and -ENOTSUP when a thread
    // sibling already exists), reports both return values over fd 1, then waits on fd 0 while
    // the parent moves its group on generation 1. Post-fence rollback is tested directly via
    // the commitReplacement gate in process-replacement.test.ts.
    [PG.execBad]: program(
      execBad,
      `(i32.store (i32.const 48) (call $exec ${execBad.ref("missing")}))
    (local.set $t (call $spawn ${execBad.ref("thread")}))
    (i32.store (i32.const 52) (call $exec ${execBad.ref("valid")}))
    (call $write_all (i32.const 1) (i32.const 48) (i32.const 8))
    (call $read_all (i32.const 0) (i32.const 60) (i32.const 1))
    (drop (call $kill (local.get $t) (i32.const ${SIGTERM})))
    (drop (call $wait (local.get $t)))
    (call $exit (i32.const 9))`,
      "(local $t i32)",
    ),
    // A host launch inherits its runtime root's session and group, then starts its own.
    [PG.host]: program(
      host,
      `(call $rec (call $self))
    (call $rec (call $getpgid (i32.const 0)))
    (call $rec (call $getsid (i32.const 0)))
    (call $rec (call $getpgid (call $self)))
    (call $rec (call $setsid))
    (call $rec (call $setpgid (i32.const 0) (i32.const 0)))
    (call $rec (call $getpgid (i32.const 999999)))
    (call $rec (call $kill_group (i32.const 0) (i32.const 0)))
    (call $emit)`,
    ),
    // Spawn attributes, a group signal to two members, and a session leader child.
    [PG.attrs]: program(
      attrs,
      `(local.set $a (call $spawn ${attrs.ref("leader")}))
    (local.set $b (call $spawn_into ${attrs.ref("into")} (local.get $a)))
    (local.set $c (call $spawn ${attrs.ref("session")}))
    (call $rec (call $self))
    (call $rec (call $getsid (i32.const 0)))
    (call $rec (local.get $a))
    (call $rec (call $getpgid (local.get $a)))
    (call $rec (call $getsid (local.get $a)))
    (call $rec (local.get $b))
    (call $rec (call $getpgid (local.get $b)))
    (call $rec (local.get $c))
    (call $rec (call $getpgid (local.get $c)))
    (call $rec (call $getsid (local.get $c)))
    (call $rec (call $spawn ${attrs.ref("both")}))
    (call $rec (call $spawn_into ${attrs.ref("into")} (local.get $c)))
    (call $rec (call $kill_group (local.get $a) (i32.const ${SIGTERM})))
    (call $rec (call $wait (local.get $a)))
    (call $rec (call $wait (local.get $b)))
    (call $rec (call $kill_group (local.get $c) (i32.const ${SIGKILL})))
    (call $rec (call $wait (local.get $c)))
    (call $rec (call $kill_group (local.get $a) (i32.const 0)))
    (call $emit)`,
      "(local $a i32) (local $b i32) (local $c i32)",
    ),
    // A signal before a child's reservation misses it; one after reaches it before launch.
    [PG.reserved]: program(
      reserved,
      `(local.set $a (call $spawn ${reserved.ref("leader")}))
    (call $rec (call $kill_group (local.get $a) (i32.const ${SIGTERM})))
    (local.set $b (call $spawn_into ${reserved.ref("into")} (local.get $a)))
    (local.set $c (call $spawn ${reserved.ref("gated")}))
    (call $rec (call $kill_group (local.get $c) (i32.const ${SIGTERM})))
    (call $marker)
    (call $rec (local.get $a))
    (call $rec (local.get $b))
    (call $rec (call $getpgid (local.get $b)))
    (call $rec (local.get $c))
    (call $rec (call $wait (local.get $a)))
    (call $rec (call $wait (local.get $b)))
    (call $rec (call $wait (local.get $c)))
    (call $emit)`,
      "(local $a i32) (local $b i32) (local $c i32)",
    ),
    // Gate child before exec-commit via pipe: parent setpgid deterministically succeeds first,
    // then unblocks the child and observes -EACCES after exec-commit while successor launch is held.
    [PG.execRace]: program(
      execRace,
      `(if (call $pipe (i32.const 64)) (then unreachable))
    (if (i32.or (i32.ne (i32.load (i32.const 64)) (i32.const 4))
                (i32.ne (i32.load (i32.const 68)) (i32.const 5))) (then unreachable))
    (local.set $a (call $spawn ${execRace.ref("child")}))
    (drop (call $fd_close (i32.const 4)))
    (local.set $job (call $job_of (local.get $a)))
    ;; Child is blocked on fd_read(0): pre-commit setpgid must succeed deterministically.
    (local.set $pre (call $setpgid (local.get $a) (i32.const 0)))
    (call $rec (local.get $pre))
    (call $rec (i32.eq (call $getpgid (local.get $a)) (local.get $a)))
    ;; Unblock child so it calls exec(PG.gatedSpin) and hits exec-commit while launch is held.
    (i32.store8 (i32.const 72) (i32.const 1))
    (call $write_all (i32.const 5) (i32.const 72) (i32.const 1))
    (drop (call $fd_close (i32.const 5)))
    (block $done (loop $race
      (local.set $result (call $setpgid (local.get $a) (i32.const 0)))
      (br_if $done (local.get $result))
      ;; An exec that failed ends the child instead; report its status.
      (local.set $wait (call $wait_job (local.get $job) (i32.const 1) (i32.const 0)))
      (br_if $race (i32.eq (local.get $wait) (i32.const -6)))))
    (call $marker)
    (call $rec (local.get $result))
    (if (i32.eqz (local.get $result))
      (then (call $rec (i32.load (i32.const 4))) (call $emit) (return)))
    (call $rec (call $kill (local.get $a) (i32.const ${SIGTERM})))
    (call $rec (call $wait (local.get $a)))
    (call $emit)`,
      "(local $a i32) (local $job i32) (local $pre i32) (local $result i32) (local $wait i32)",
    ),
    // Both pre-fence failure (-ENOENT) and post-fence admission rollback (-ENOTSUP) reopen
    // generation 1 with the parent still able to change the child's process group.
    [PG.execFail]: program(
      execFail,
      `(if (call $pipe (i32.const 64)) (then unreachable))
    (if (call $pipe (i32.const 72)) (then unreachable))
    (if (i32.or (i32.ne (i32.load (i32.const 64)) (i32.const 4))
                (i32.ne (i32.load (i32.const 68)) (i32.const 5))) (then unreachable))
    (if (i32.or (i32.ne (i32.load (i32.const 72)) (i32.const 6))
                (i32.ne (i32.load (i32.const 76)) (i32.const 7))) (then unreachable))
    (local.set $a (call $spawn ${execFail.ref("child")}))
    (drop (call $fd_close (i32.const 4)))
    (drop (call $fd_close (i32.const 7)))
    ;; Block until the child has completed both failed execs (pre-fence ENOENT and post-fence ENOTSUP).
    (call $read_all (i32.const 6) (i32.const 80) (i32.const 8))
    (drop (call $fd_close (i32.const 6)))
    (call $rec (i32.load (i32.const 80)))
    (call $rec (i32.load (i32.const 84)))
    ;; Generation 1 is reopened: parent setpgid moves the child into its own group and back.
    (call $rec (call $setpgid (local.get $a) (i32.const 0)))
    (call $rec (i32.eq (call $getpgid (local.get $a)) (local.get $a)))
    (call $rec (call $setpgid (local.get $a) (call $getpgid (i32.const 0))))
    (call $rec (i32.eq (call $getpgid (local.get $a)) (call $getpgid (i32.const 0))))
    ;; Release child to stop its sibling thread and exit 9.
    (i32.store8 (i32.const 88) (i32.const 1))
    (call $write_all (i32.const 5) (i32.const 88) (i32.const 1))
    (drop (call $fd_close (i32.const 5)))
    (call $rec (call $wait (local.get $a)))
    (call $emit)`,
      "(local $a i32)",
    ),
    // The mover's children keep the group fixed by their spawn turn while launch is held,
    // even though the mover changes groups between the two spawns.
    [PG.mover]: program(
      mover,
      `(call $rec (call $self))
    (call $rec (call $getpgid (i32.const 0)))
    (local.set $a (call $spawn ${mover.ref("gated")}))
    (call $rec (call $setpgid (i32.const 0) (i32.const 0)))
    (local.set $b (call $spawn ${mover.ref("gated")}))
    (call $rec (call $getpgid (local.get $a)))
    (call $rec (call $getpgid (local.get $b)))
    (call $rec (call $getsid (local.get $b)))
    (call $marker)
    (call $rec (call $kill (local.get $a) (i32.const ${SIGTERM})))
    (call $rec (call $kill_group (i32.const 0) (i32.const 0)))
    (call $rec (call $kill (local.get $b) (i32.const ${SIGTERM})))
    (call $rec (call $wait (local.get $a)))
    (call $rec (call $wait (local.get $b)))
    (call $emit)`,
      "(local $a i32) (local $b i32)",
    ),
    // A thread member shares its process's membership, and its setsid moves the process.
    [PG.thread]: program(
      thread,
      `(call $rec (call $self))
    (call $rec (call $getpgid (i32.const 0)))
    (call $rec (call $setsid))
    (call $rec (call $getsid (i32.const 0)))
    (call $emit)`,
    ),
    [PG.threads]: program(
      threads,
      `(call $rec (call $self))
    (call $rec (call $getpgid (i32.const 0)))
    (local.set $a (call $spawn ${threads.ref("member")}))
    (call $rec (call $wait (local.get $a)))
    (call $rec (call $getpgid (i32.const 0)))
    (call $rec (call $getsid (i32.const 0)))
    (call $rec (call $setsid))
    (call $emit)`,
      "(local $a i32)",
    ),
    [PG.move]: program(
      move,
      `(local.set $a (call $spawn ${move.ref("mover")}))
    (call $rec (call $self))
    (call $rec (call $getpgid (i32.const 0)))
    (call $rec (call $wait (local.get $a)))
    (call $emit)`,
      "(local $a i32)",
    ),
  };
}

export async function compileProcessGroupGuests(): Promise<ProcessGroupGuests> {
  const compiler = await wabt();
  const guests: ProcessGroupGuests = {};
  for (const [path, wat] of Object.entries(Object.assign({}, children, scenarios()))) {
    const module = compiler.parseWat(path, wat);
    try {
      guests[path] = new Uint8Array(module.toBinary({}).buffer);
    } finally {
      module.destroy();
    }
  }
  return guests;
}
