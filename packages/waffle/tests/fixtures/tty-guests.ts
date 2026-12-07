import wabt from "wabt";
import { TtyIoctl, TtyOpenFlag } from "../../proc/tty/table.js";
import type { TtyGuests } from "./tty-e2e.js";
import { TTY } from "./tty-paths.js";

const SIGINT = 2;
const SIGWINCH = 28;
const OUT = 32768;
const JSON_BASE = 1024;
const SCRATCH = 16384;

function escapeBytes(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += "\\" + bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

class StringTable {
  private cursor = JSON_BASE;
  readonly segments: string[] = [];
  private readonly spans = new Map<string, [number, number]>();

  add(name: string, value: string): this {
    const byteLength = new TextEncoder().encode(value).byteLength;
    this.spans.set(name, [this.cursor, byteLength]);
    this.segments.push(`(data (i32.const ${this.cursor}) "${escapeBytes(value)}")`);
    this.cursor += byteLength + 8;
    if (this.cursor >= SCRATCH) throw new RangeError("TTY guest string table overflow");
    return this;
  }

  ref(name: string): string {
    const span = this.spans.get(name);
    if (!span) throw new Error(`missing TTY guest string: ${name}`);
    return `(i32.const ${span[0]}) (i32.const ${span[1]})`;
  }
}

function spawnJson(
  executable: string,
  fds: readonly { readonly parent: number; readonly child: number }[],
): string {
  return JSON.stringify({
    executable,
    argv: [executable],
    env: {},
    cwd: "/",
    job: -1,
    fds,
  });
}

function execJson(
  executable: string,
  fds: readonly { readonly parent: number; readonly child: number }[] = [],
): string {
  return JSON.stringify({
    executable,
    argv: [executable],
    env: {},
    cwd: "/",
    fds,
  });
}

const imports = `
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_fdstat_get" (func $fd_fdstat_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_fdstat_set_flags" (func $fd_fdstat_set_flags (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_filestat_get" (func $path_filestat_get (param i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll_oneoff (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
  (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
  (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
  (import "runtime_proc" "job_of" (func $job_of (param i32) (result i32)))
  (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "setsid" (func $setsid (result i32)))
  (import "runtime_proc" "process_id" (func $process_id (result i32)))
  (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
  (import "runtime_proc" "interrupted" (func $interrupted (result i32)))
  (import "runtime_proc" "fd_kind" (func $fd_kind (param i32) (result i32)))
  (import "runtime_proc" "tty_openpt" (func $tty_openpt (param i32 i32) (result i32)))
  (import "runtime_proc" "tty_open_peer" (func $tty_open_peer (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "tty_ioctl" (func $tty_ioctl (param i32 i32 i32) (result i32)))`;

const helpers = `
  (global $out (mut i32) (i32.const ${OUT}))
  (func $rec (param $value i32)
    (i32.store (global.get $out) (local.get $value))
    (global.set $out (i32.add (global.get $out) (i32.const 4))))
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
  (func $read_exact (param $fd i32) (param $ptr i32) (param $left i32)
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
  (func $read_once (param $fd i32) (param $ptr i32) (param $cap i32) (result i32)
    (i32.store (i32.const 16) (local.get $ptr))
    (i32.store (i32.const 20) (local.get $cap))
    (call $fd_read (local.get $fd) (i32.const 16) (i32.const 1) (i32.const 24)))
  (func $emit
    (call $write_all (i32.const 1) (i32.const ${OUT}) (i32.sub (global.get $out) (i32.const ${OUT}))))
  (func $wait_pid (param $pid i32) (result i32)
    (local $job i32)
    (local.set $job (call $job_of (local.get $pid)))
    (if (i32.lt_s (call $wait_job (local.get $job) (i32.const 0) (i32.const 256)) (i32.const 0))
      (then unreachable))
    (i32.load (i32.const 260)))
  (func $sleep_ms (param $ms i32)
    (i64.store (i32.const 512) (i64.const 1))
    (i32.store8 (i32.const 520) (i32.const 0))
    (i32.store (i32.const 528) (i32.const 1))
    (i64.store (i32.const 536) (i64.mul (i64.extend_i32_u (local.get $ms)) (i64.const 1000000)))
    (i64.store (i32.const 544) (i64.const 0))
    (i32.store16 (i32.const 552) (i32.const 0))
    (drop (call $poll_oneoff (i32.const 512) (i32.const 576) (i32.const 1) (i32.const 640))))`;

function moduleWat(strings: StringTable, locals: string, body: string): string {
  return `(module
  ${imports}
  (memory (export "memory") 2)
  ${strings.segments.join("\n  ")}
  ${helpers}
  (func (export "_start")
    ${locals}
    ${body}
    (call $exit (i32.const 0))))`;
}

/**
 * Scenario 1: Full-duplex I/O, canonical VERASE + echo, raw mode toggle,
 * and cross-worker TIOCSWINSZ -> SIGWINCH -> TIOCGWINSZ round-trip.
 */
function buildDuplex(): Record<string, string> {
  // Child receives: fd 4 = slave, fd 5 = report pipe write end
  const childStrings = new StringTable().add("ok", "OK:");
  const child = moduleWat(
    childStrings,
    "(local $n i32) (local $sig i32) (local $lflag i32)",
    `
    ;; Handle SIGWINCH
    (drop (call $signal (i32.const ${SIGWINCH}) (i32.const 2)))
    ;; Read canonical line "ho\\n" (3 bytes) from slave fd 4
    (call $read_exact (i32.const 4) (i32.const 16384) (i32.const 3))
    ;; Reply "OK:ho\\n" on slave fd 4 (exercises OPOST|ONLCR -> \\r\\n)
    (call $write_all (i32.const 4) ${childStrings.ref("ok")})
    (call $write_all (i32.const 4) (i32.const 16384) (i32.const 3))
    ;; Switch slave to raw mode (clear ICANON=2 and ECHO=8)
    (if (call $tty_ioctl (i32.const 4) (i32.const ${TtyIoctl.TCGETS}) (i32.const 16448))
      (then unreachable))
    (local.set $lflag (i32.load (i32.const 16460)))
    (i32.store (i32.const 16460) (i32.and (local.get $lflag) (i32.const -11)))
    (if (call $tty_ioctl (i32.const 4) (i32.const ${TtyIoctl.TCSETS}) (i32.const 16448))
      (then unreachable))
    ;; Tell parent we are in raw mode and ready for resize + raw byte ('!')
    (i32.store8 (i32.const 16500) (i32.const 82))
    (call $write_all (i32.const 5) (i32.const 16500) (i32.const 1))
    ;; Read 1 raw byte ('!') from slave, retrying if interrupted by SIGWINCH
    (block $got_raw (loop $retry
      (local.set $n (call $read_once (i32.const 4) (i32.const 16512) (i32.const 1)))
      (if (i32.eq (local.get $n) (i32.const 27))
        (then
          (if (i32.eq (call $interrupted) (i32.const ${SIGWINCH}))
            (then (local.set $sig (i32.const ${SIGWINCH}))))
          (br $retry)))
      (if (i32.ne (local.get $n) (i32.const 0)) (then unreachable))
      (br $got_raw)))
    (if (i32.eqz (local.get $sig))
      (then
        (if (i32.eq (call $interrupted) (i32.const ${SIGWINCH}))
          (then (local.set $sig (i32.const ${SIGWINCH}))))))
    ;; Read winsize via TIOCGWINSZ into 16600
    (if (call $tty_ioctl (i32.const 4) (i32.const ${TtyIoctl.TIOCGWINSZ}) (i32.const 16600))
      (then unreachable))
    ;; Send 4 i32s to parent: rawByte, rows, cols, sigwinch
    (i32.store (i32.const 16700) (i32.load8_u (i32.const 16512)))
    (i32.store (i32.const 16704) (i32.load16_u (i32.const 16600)))
    (i32.store (i32.const 16708) (i32.load16_u (i32.const 16602)))
    (i32.store (i32.const 16712) (local.get $sig))
    (call $write_all (i32.const 5) (i32.const 16700) (i32.const 16))`,
  );

  // Parent creates session + PTY + report pipe, spawns child
  // fd 0/1/2 = stdio, fd 3 = / preopen, pipe = 4,5, openpt = 6, open_peer = 7
  const parentStrings = new StringTable()
    .add(
      "spawn",
      spawnJson(TTY.duplexChild, [
        { parent: 7, child: 4 },
        { parent: 5, child: 5 },
      ]),
    )
    .add("input", "hi\x7fo\n")
    .add("bang", "!")
    .add("pts0", "dev/pts/0");
  const parent = moduleWat(
    parentStrings,
    "(local $p0 i32) (local $p1 i32) (local $master i32) (local $slave i32) (local $pid i32) (local $got i32) (local $err i32) (local $hasOk i32) (local $i i32)",
    `
    (drop (call $setsid))
    ;; Before opening master: stat("/dev/pts/0") -> ENOENT (44)
    (call $rec (call $path_filestat_get (i32.const 3) (i32.const 0) ${parentStrings.ref("pts0")} (i32.const 18000)))
    (if (call $pipe (i32.const 16384)) (then unreachable))
    (local.set $p0 (i32.load (i32.const 16384)))
    (local.set $p1 (i32.load (i32.const 16388)))
    (if (call $tty_openpt (i32.const 0) (i32.const 16392)) (then unreachable))
    (local.set $master (i32.load (i32.const 16392)))
    ;; While master is live: stat("/dev/pts/0") -> SUCCESS (0)
    (call $rec (call $path_filestat_get (i32.const 3) (i32.const 0) ${parentStrings.ref("pts0")} (i32.const 18000)))
    (i32.store (i32.const 16400) (i32.const 0))
    (if (call $tty_ioctl (local.get $master) (i32.const ${TtyIoctl.TIOCSPTLCK}) (i32.const 16400))
      (then unreachable))
    (if (call $tty_open_peer (local.get $master) (i32.const 0) (i32.const 16396)) (then unreachable))
    (local.set $slave (i32.load (i32.const 16396)))
    (call $rec (call $fd_kind (local.get $master)))
    (call $rec (call $fd_kind (local.get $slave)))
    ;; Spawn child with slave -> 4, report write -> 5
    (local.set $pid (call $spawn ${parentStrings.ref("spawn")}))
    (if (i32.le_s (local.get $pid) (i32.const 0)) (then unreachable))
    (drop (call $fd_close (local.get $p1)))
    ;; Send "hi<DEL>o\\n" to master
    (call $write_all (local.get $master) ${parentStrings.ref("input")})
    ;; Wait for child's 1-byte raw-ready signal on pipe
    (call $read_exact (local.get $p0) (i32.const 16416) (i32.const 1))
    ;; Drain master output (echo + "OK:ho\\r\\n") using nonblocking reads until EAGAIN
    (drop (call $fd_fdstat_set_flags (local.get $master) (i32.const 4)))
    (block $drained (loop $drain
      (local.set $err (call $read_once (local.get $master) (i32.add (i32.const 17000) (local.get $got)) (i32.const 256)))
      (br_if $drained (i32.ne (local.get $err) (i32.const 0)))
      (local.set $got (i32.add (local.get $got) (i32.load (i32.const 24))))
      (br $drain)))
    ;; Scan drained output for "OK:ho\\r\\n" (79,75,58,104,111,13,10)
    (block $found (loop $scan
      (br_if $found (i32.gt_s (i32.add (local.get $i) (i32.const 7)) (local.get $got)))
      (if (i32.and
            (i32.and
              (i32.eq (i32.load8_u (i32.add (i32.const 17000) (local.get $i))) (i32.const 79))
              (i32.eq (i32.load8_u (i32.add (i32.const 17001) (local.get $i))) (i32.const 75)))
            (i32.and
              (i32.eq (i32.load8_u (i32.add (i32.const 17005) (local.get $i))) (i32.const 13))
              (i32.eq (i32.load8_u (i32.add (i32.const 17006) (local.get $i))) (i32.const 10))))
        (then
          (local.set $hasOk (i32.const 1))
          (br $found)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $scan)))
    (call $rec (local.get $hasOk))
    ;; Resize master to 42x132 -> triggers SIGWINCH to child
    (i32.store16 (i32.const 16432) (i32.const 42))
    (i32.store16 (i32.const 16434) (i32.const 132))
    (i32.store16 (i32.const 16436) (i32.const 1056))
    (i32.store16 (i32.const 16438) (i32.const 672))
    (if (call $tty_ioctl (local.get $master) (i32.const ${TtyIoctl.TIOCSWINSZ}) (i32.const 16432))
      (then unreachable))
    ;; Brief pause so SIGWINCH arrives before '!' wakes raw read
    (call $sleep_ms (i32.const 20))
    (call $write_all (local.get $master) ${parentStrings.ref("bang")})
    ;; Read 4-int report from child
    (call $read_exact (local.get $p0) (i32.const 16448) (i32.const 16))
    (call $rec (i32.load (i32.const 16448)))
    (call $rec (i32.load (i32.const 16452)))
    (call $rec (i32.load (i32.const 16456)))
    (call $rec (i32.load (i32.const 16460)))
    (call $rec (call $wait_pid (local.get $pid)))
    ;; Handle SIGHUP so closing our own controlling master delivers SIGHUP cleanly to us!
    (drop (call $signal (i32.const 1) (i32.const 2)))
    (drop (call $fd_close (local.get $slave)))
    (drop (call $fd_close (local.get $master)))
    (call $rec (call $interrupted))
    ;; After master closes: stat("/dev/pts/0") -> ENOENT (44)
    (call $rec (call $path_filestat_get (i32.const 3) (i32.const 0) ${parentStrings.ref("pts0")} (i32.const 18000)))
    (drop (call $fd_close (local.get $p0)))
    (call $emit)`,
  );

  return { [TTY.duplex]: parent, [TTY.duplexChild]: child };
}

/**
 * Scenario 2: Real ^C (SIGINT) from master cancels child's parked blocking read
 * with EINTR, and child immediately reuses the same owner lane for ioctl + next read.
 */
function buildCtrlC(): Record<string, string> {
  const childStrings = new StringTable();
  const child = moduleWat(
    childStrings,
    "(local $err i32) (local $sig i32)",
    `
    (drop (call $signal (i32.const ${SIGINT}) (i32.const 2)))
    ;; Signal parent that we are about to park in blocking fd_read(4)
    (i32.store8 (i32.const 16384) (i32.const 65))
    (call $write_all (i32.const 5) (i32.const 16384) (i32.const 1))
    ;; Blocking read on slave fd 4 -> interrupted by SIGINT -> EINTR (27)
    (local.set $err (call $read_once (i32.const 4) (i32.const 16400) (i32.const 16)))
    (local.set $sig (call $interrupted))
    ;; Immediately reuse owner lane: TIOCGWINSZ on fd 4
    (i32.store (i32.const 16500) (local.get $err))
    (i32.store (i32.const 16504) (local.get $sig))
    (i32.store (i32.const 16508) (call $tty_ioctl (i32.const 4) (i32.const ${TtyIoctl.TIOCGWINSZ}) (i32.const 16600)))
    ;; Tell parent we are ready for post-EINTR line "ok\\n"
    (i32.store8 (i32.const 16385) (i32.const 66))
    (call $write_all (i32.const 5) (i32.const 16385) (i32.const 1))
    (call $read_exact (i32.const 4) (i32.const 16700) (i32.const 3))
    (i32.store (i32.const 16512) (i32.load8_u (i32.const 16700)))
    (call $write_all (i32.const 5) (i32.const 16500) (i32.const 16))`,
  );

  const parentStrings = new StringTable()
    .add(
      "spawn",
      spawnJson(TTY.ctrlcChild, [
        { parent: 7, child: 4 },
        { parent: 5, child: 5 },
      ]),
    )
    .add("ctrlc", "\x03")
    .add("after", "ok\n");
  const parent = moduleWat(
    parentStrings,
    "(local $p0 i32) (local $p1 i32) (local $master i32) (local $slave i32) (local $pid i32)",
    `
    (drop (call $setsid))
    (if (call $pipe (i32.const 16384)) (then unreachable))
    (local.set $p0 (i32.load (i32.const 16384)))
    (local.set $p1 (i32.load (i32.const 16388)))
    (if (call $tty_openpt (i32.const 0) (i32.const 16392)) (then unreachable))
    (local.set $master (i32.load (i32.const 16392)))
    (i32.store (i32.const 16400) (i32.const 0))
    (if (call $tty_ioctl (local.get $master) (i32.const ${TtyIoctl.TIOCSPTLCK}) (i32.const 16400))
      (then unreachable))
    (if (call $tty_open_peer (local.get $master) (i32.const 0) (i32.const 16396)) (then unreachable))
    (local.set $slave (i32.load (i32.const 16396)))
    ;; Ignore SIGINT in parent so ^C delivered to foreground group interrupts child only!
    (drop (call $signal (i32.const ${SIGINT}) (i32.const 1)))
    (local.set $pid (call $spawn ${parentStrings.ref("spawn")}))
    (if (i32.le_s (local.get $pid) (i32.const 0)) (then unreachable))
    (drop (call $fd_close (local.get $p1)))
    ;; Wait for child ready byte, pause briefly so child parks in owner lane, then send ^C
    (call $read_exact (local.get $p0) (i32.const 16416) (i32.const 1))
    (call $sleep_ms (i32.const 40))
    (call $write_all (local.get $master) ${parentStrings.ref("ctrlc")})
    ;; Wait for child post-EINTR ready byte, then send "ok\\n"
    (call $read_exact (local.get $p0) (i32.const 16417) (i32.const 1))
    (call $write_all (local.get $master) ${parentStrings.ref("after")})
    ;; Read 4-int report: err (27=EINTR), sig (2=SIGINT), ioctlRc (0), firstByte (111='o')
    (call $read_exact (local.get $p0) (i32.const 16448) (i32.const 16))
    (call $rec (i32.load (i32.const 16448)))
    (call $rec (i32.load (i32.const 16452)))
    (call $rec (i32.load (i32.const 16456)))
    (call $rec (i32.load (i32.const 16460)))
    (call $rec (call $wait_pid (local.get $pid)))
    (drop (call $signal (i32.const 1) (i32.const 1)))
    (drop (call $fd_close (local.get $slave)))
    (drop (call $fd_close (local.get $master)))
    (drop (call $fd_close (local.get $p0)))
    (call $emit)`,
  );

  return { [TTY.ctrlc]: parent, [TTY.ctrlcChild]: child };
}

/**
 * Scenario 3: Grandchild holding last slave reference, exec inheritance, O_CLOEXEC,
 * failed exec releasing staged TTY transfer, and open-description FDFLAG_NONBLOCK sharing.
 */
function buildGrandchild(): Record<string, string> {
  // Leaf (grandchild after exec): inherits fd 4 = slave, fd 5 = report pipe, fd 6 was CLOEXEC (dropped at spawn)
  const leafStrings = new StringTable().add("gc", "gc\n");
  const leaf = moduleWat(
    leafStrings,
    "(local $cloexecErr i32)",
    `
    ;; Verify fd 6 (O_CLOEXEC in parent) was not inherited -> fd_fdstat_get returns EBADF (8)
    (local.set $cloexecErr (call $fd_fdstat_get (i32.const 6) (i32.const 16384)))
    (i32.store (i32.const 16500) (local.get $cloexecErr))
    ;; Clear FDFLAG_NONBLOCK on fd 4 so parent observes shared open-description flag update!
    (drop (call $fd_fdstat_set_flags (i32.const 4) (i32.const 0)))
    (call $write_all (i32.const 5) (i32.const 16500) (i32.const 4))
    ;; Wait briefly so parent closes its slave before leaf writes "gc\\n" and exits
    (call $sleep_ms (i32.const 20))
    (call $write_all (i32.const 4) ${leafStrings.ref("gc")})
    (drop (call $fd_close (i32.const 4)))`,
  );

  // Mid (child): checks inherited FDFLAG_NONBLOCK on fd 4, tests failed exec rollback, execs leaf!
  const midFds = [
    { parent: 4, child: 4 },
    { parent: 5, child: 5 },
  ];
  const midStrings = new StringTable()
    .add("missingExec", execJson("/bin/does-not-exist", midFds))
    .add("leafExec", execJson(TTY.grandchildLeaf, midFds));
  const mid = moduleWat(
    midStrings,
    "(local $inheritedFlags i32) (local $badExec i32)",
    `
    ;; Read inherited fdflags on fd 4 (must include FDFLAG_NONBLOCK = 4)
    (if (call $fd_fdstat_get (i32.const 4) (i32.const 16384)) (then unreachable))
    (local.set $inheritedFlags (i32.load16_u (i32.const 16386)))
    ;; Attempt failed exec -> must fail and leave fd 4 intact + release staged TTY transfer!
    (local.set $badExec (call $exec ${midStrings.ref("missingExec")}))
    (i32.store (i32.const 16500) (local.get $inheritedFlags))
    (i32.store (i32.const 16504) (local.get $badExec))
    (call $write_all (i32.const 5) (i32.const 16500) (i32.const 8))
    ;; Real exec into leaf -> preserves fd 4 (slave) & fd 5 (pipe), closes fd 6 (CLOEXEC)!
    (drop (call $exec ${midStrings.ref("leafExec")}))
    unreachable`,
  );

  // Parent: fd 3 = /, pipe(4,5), master(6), slave(7), cloexecSlave(8)
  const parentStrings = new StringTable().add(
    "spawnMid",
    spawnJson(TTY.grandchildMid, [
      { parent: 7, child: 4 },
      { parent: 5, child: 5 },
      { parent: 8, child: 6 },
    ]),
  );
  const parent = moduleWat(
    parentStrings,
    "(local $p0 i32) (local $p1 i32) (local $master i32) (local $slave i32) (local $cloexec i32) (local $pid i32) (local $afterFlags i32) (local $eioErr i32)",
    `
    (if (call $pipe (i32.const 16384)) (then unreachable))
    (local.set $p0 (i32.load (i32.const 16384)))
    (local.set $p1 (i32.load (i32.const 16388)))
    (if (call $tty_openpt (i32.const 0) (i32.const 16392)) (then unreachable))
    (local.set $master (i32.load (i32.const 16392)))
    (i32.store (i32.const 16400) (i32.const 0))
    (if (call $tty_ioctl (local.get $master) (i32.const ${TtyIoctl.TIOCSPTLCK}) (i32.const 16400))
      (then unreachable))
    (if (call $tty_open_peer (local.get $master) (i32.const ${TtyOpenFlag.NOCTTY}) (i32.const 16396))
      (then unreachable))
    (local.set $slave (i32.load (i32.const 16396)))
    (if (call $tty_open_peer (local.get $master) (i32.const ${TtyOpenFlag.NOCTTY | TtyOpenFlag.CLOEXEC}) (i32.const 16404))
      (then unreachable))
    (local.set $cloexec (i32.load (i32.const 16404)))
    ;; Set FDFLAG_NONBLOCK (4) on slave BEFORE spawning mid
    (if (call $fd_fdstat_set_flags (local.get $slave) (i32.const 4)) (then unreachable))
    ;; Spawn mid with slave -> 4, pipeWrite -> 5, cloexec -> 6
    (local.set $pid (call $spawn ${parentStrings.ref("spawnMid")}))
    (if (i32.le_s (local.get $pid) (i32.const 0)) (then unreachable))
    ;; Parent closes pipe write end & cloexec slave, keeps slave briefly to observe leaf clearing NONBLOCK
    (drop (call $fd_close (local.get $p1)))
    (drop (call $fd_close (local.get $cloexec)))
    ;; Read mid's report: inheritedFlags (4), badExec (<0)
    (call $read_exact (local.get $p0) (i32.const 16448) (i32.const 8))
    (call $rec (i32.load (i32.const 16448)))
    (call $rec (i32.load (i32.const 16452)))
    ;; Read leaf's report: cloexecErr (8=EBADF)
    (call $read_exact (local.get $p0) (i32.const 16456) (i32.const 4))
    (call $rec (i32.load (i32.const 16456)))
    ;; Verify parent's slave fd now sees FDFLAG_NONBLOCK cleared (0) via shared open description!
    (if (call $fd_fdstat_get (local.get $slave) (i32.const 16480)) (then unreachable))
    (local.set $afterFlags (i32.load16_u (i32.const 16482)))
    (call $rec (local.get $afterFlags))
    ;; Parent now closes its own slave ref -> ONLY leaf (grandchild) holds the slave!
    (drop (call $fd_close (local.get $slave)))
    ;; Read "gc\\r\\n" (4 bytes) from master (must NOT see EIO while leaf is alive)
    (call $read_exact (local.get $master) (i32.const 16520) (i32.const 4))
    (call $rec (i32.load8_u (i32.const 16520)))
    (call $rec (i32.load8_u (i32.const 16522)))
    ;; Wait for child/leaf job to exit -> last slave closes -> master read returns EIO (29)!
    (call $rec (call $wait_pid (local.get $pid)))
    (local.set $eioErr (call $read_once (local.get $master) (i32.const 16540) (i32.const 16)))
    (call $rec (local.get $eioErr))
    (drop (call $fd_close (local.get $master)))
    (drop (call $fd_close (local.get $p0)))
    (call $emit)`,
  );

  return {
    [TTY.grandchild]: parent,
    [TTY.grandchildMid]: mid,
    [TTY.grandchildLeaf]: leaf,
  };
}

/**
 * Scenario 4: Mixed poll_oneoff (TTY slave + pipe), EOF-only canonical poll,
 * zero-length read non-consumption, and FIONREAD.
 */
function buildPoll(): Record<string, string> {
  const strings = new StringTable().add("p", "p").add("eof", "\x04").add("line", "abc\n");
  const guest = moduleWat(
    strings,
    "(local $p0 i32) (local $p1 i32) (local $master i32) (local $slave i32)",
    `
    (if (call $pipe (i32.const 16384)) (then unreachable))
    (local.set $p0 (i32.load (i32.const 16384)))
    (local.set $p1 (i32.load (i32.const 16388)))
    (if (call $tty_openpt (i32.const 0) (i32.const 16392)) (then unreachable))
    (local.set $master (i32.load (i32.const 16392)))
    (i32.store (i32.const 16400) (i32.const 0))
    (if (call $tty_ioctl (local.get $master) (i32.const ${TtyIoctl.TIOCSPTLCK}) (i32.const 16400))
      (then unreachable))
    (if (call $tty_open_peer (local.get $master) (i32.const ${TtyOpenFlag.NOCTTY}) (i32.const 16396))
      (then unreachable))
    (local.set $slave (i32.load (i32.const 16396)))
    ;; Write 1 byte to pipe only, then poll_oneoff on [slave(ud=10), p0(ud=20)] -> only p0 fires!
    (call $write_all (local.get $p1) ${strings.ref("p")})
    ;; Sub 0 @ 17000: ud=10, tag=1 (fd_read), fd=slave
    (i64.store (i32.const 17000) (i64.const 10))
    (i32.store8 (i32.const 17008) (i32.const 1))
    (i32.store (i32.const 17016) (local.get $slave))
    ;; Sub 1 @ 17048: ud=20, tag=1 (fd_read), fd=p0
    (i64.store (i32.const 17048) (i64.const 20))
    (i32.store8 (i32.const 17056) (i32.const 1))
    (i32.store (i32.const 17064) (local.get $p0))
    (if (call $poll_oneoff (i32.const 17000) (i32.const 17200) (i32.const 2) (i32.const 17400))
      (then unreachable))
    (call $rec (i32.load (i32.const 17400)))
    (call $rec (i32.wrap_i64 (i64.load (i32.const 17200))))
    ;; Drain pipe byte
    (call $read_exact (local.get $p0) (i32.const 17500) (i32.const 1))
    ;; Write ^D (EOF) to master -> poll_oneoff fires on slave(ud=10) with nbytes=0, flags=0 (not hangup)!
    (call $write_all (local.get $master) ${strings.ref("eof")})
    (if (call $poll_oneoff (i32.const 17000) (i32.const 17200) (i32.const 2) (i32.const 17400))
      (then unreachable))
    (call $rec (i32.load (i32.const 17400)))
    (call $rec (i32.wrap_i64 (i64.load (i32.const 17200))))
    (call $rec (i32.wrap_i64 (i64.load (i32.const 17216))))
    (call $rec (i32.load16_u (i32.const 17224)))
    ;; Write "abc\\n" behind the EOF -> FIONREAD must report 4 (skipping EOF)
    (call $write_all (local.get $master) ${strings.ref("line")})
    (if (call $tty_ioctl (local.get $slave) (i32.const ${TtyIoctl.FIONREAD}) (i32.const 17600))
      (then unreachable))
    (call $rec (i32.load (i32.const 17600)))
    ;; Zero-length read does NOT consume EOF; next nonzero read returns 0 (EOF)
    (if (call $read_once (local.get $slave) (i32.const 17700) (i32.const 0)) (then unreachable))
    (call $rec (i32.load (i32.const 24)))
    (if (call $read_once (local.get $slave) (i32.const 17700) (i32.const 16)) (then unreachable))
    (call $rec (i32.load (i32.const 24)))
    ;; Next read gets "abc\\n" (4 bytes)
    (if (call $read_once (local.get $slave) (i32.const 17700) (i32.const 16)) (then unreachable))
    (call $rec (i32.load (i32.const 24)))
    (drop (call $fd_close (local.get $slave)))
    (drop (call $fd_close (local.get $master)))
    (drop (call $fd_close (local.get $p0)))
    (drop (call $fd_close (local.get $p1)))
    (call $emit)`,
  );
  return { [TTY.poll]: guest };
}

/**
 * Slice 4 Scenario A: Guest attached via `runtime.openTerminal()` + `spawn(..., { terminal })`.
 * Verifies stdio TTY kinds, initial winsize (30x90), session/pgrp = own pid, canonical line
 * echo & edit, switching to raw mode, SIGWINCH + TIOCGWINSZ after resize (44x120), and raw read.
 */
function buildHostInteractive(): Record<string, string> {
  const strings = new StringTable()
    .add("ready", "READY\n")
    .add("echo", "ECHO:")
    .add("raw", "RAW\n")
    .add("ok", "OK\n");
  const interactive = moduleWat(
    strings,
    "(local $pid i32) (local $lflag i32) (local $n i32) (local $sig i32)",
    `
    ;; Verify fds 0, 1, 2 are TTYs (fd_kind === 2)
    (if (i32.ne (call $fd_kind (i32.const 0)) (i32.const 2)) (then unreachable))
    (if (i32.ne (call $fd_kind (i32.const 1)) (i32.const 2)) (then unreachable))
    (if (i32.ne (call $fd_kind (i32.const 2)) (i32.const 2)) (then unreachable))
    ;; Verify new session leader with ctty = tty and fg pgrp = own pid
    (local.set $pid (call $process_id))
    (if (call $tty_ioctl (i32.const 0) (i32.const ${TtyIoctl.TIOCGSID}) (i32.const 16384))
      (then unreachable))
    (if (i32.ne (i32.load (i32.const 16384)) (local.get $pid)) (then unreachable))
    (if (call $tty_ioctl (i32.const 0) (i32.const ${TtyIoctl.TIOCGPGRP}) (i32.const 16388))
      (then unreachable))
    (if (i32.ne (i32.load (i32.const 16388)) (local.get $pid)) (then unreachable))
    ;; Verify initial winsize 30 rows x 90 cols
    (if (call $tty_ioctl (i32.const 0) (i32.const ${TtyIoctl.TIOCGWINSZ}) (i32.const 16400))
      (then unreachable))
    (if (i32.ne (i32.load16_u (i32.const 16400)) (i32.const 30)) (then unreachable))
    (if (i32.ne (i32.load16_u (i32.const 16402)) (i32.const 90)) (then unreachable))
    ;; Handle SIGWINCH
    (drop (call $signal (i32.const ${SIGWINCH}) (i32.const 2)))
    ;; Announce ready, read canonical line "ho\\n" (from host typing "hi\\x7fo\\n"), echo back
    (call $write_all (i32.const 1) ${strings.ref("ready")})
    (call $read_exact (i32.const 0) (i32.const 16416) (i32.const 3))
    (call $write_all (i32.const 1) ${strings.ref("echo")})
    (call $write_all (i32.const 1) (i32.const 16416) (i32.const 3))
    ;; Switch to raw mode (clear ICANON=2 and ECHO=8, VMIN=1, VTIME=0)
    (if (call $tty_ioctl (i32.const 0) (i32.const ${TtyIoctl.TCGETS}) (i32.const 16448))
      (then unreachable))
    (local.set $lflag (i32.load (i32.const 16460)))
    (i32.store (i32.const 16460) (i32.and (local.get $lflag) (i32.const -11)))
    (i32.store8 (i32.const 16471) (i32.const 1))
    (i32.store8 (i32.const 16470) (i32.const 0))
    (if (call $tty_ioctl (i32.const 0) (i32.const ${TtyIoctl.TCSETS}) (i32.const 16448))
      (then unreachable))
    (call $write_all (i32.const 1) ${strings.ref("raw")})
    ;; Read 1 raw byte ('Z' = 90), retrying across SIGWINCH
    (block $got_raw (loop $retry
      (local.set $n (call $read_once (i32.const 0) (i32.const 16512) (i32.const 1)))
      (if (i32.eq (local.get $n) (i32.const 27))
        (then
          (if (i32.eq (call $interrupted) (i32.const ${SIGWINCH}))
            (then (local.set $sig (i32.const ${SIGWINCH}))))
          (br $retry)))
      (if (i32.ne (local.get $n) (i32.const 0)) (then unreachable))
      (br $got_raw)))
    (if (i32.eqz (local.get $sig))
      (then
        (if (i32.eq (call $interrupted) (i32.const ${SIGWINCH}))
          (then (local.set $sig (i32.const ${SIGWINCH}))))))
    (if (i32.ne (local.get $sig) (i32.const ${SIGWINCH})) (then unreachable))
    (if (i32.ne (i32.load8_u (i32.const 16512)) (i32.const 90)) (then unreachable))
    ;; Verify resized winsize 44 rows x 120 cols
    (if (call $tty_ioctl (i32.const 0) (i32.const ${TtyIoctl.TIOCGWINSZ}) (i32.const 16600))
      (then unreachable))
    (if (i32.ne (i32.load16_u (i32.const 16600)) (i32.const 44)) (then unreachable))
    (if (i32.ne (i32.load16_u (i32.const 16602)) (i32.const 120)) (then unreachable))
    (call $write_all (i32.const 1) ${strings.ref("ok")})`,
  );

  // Slice 4 Scenario B: tight CPU loop interrupted by host Ctrl+C (SIGINT)
  const cpuStrings = new StringTable().add("spin", "SPIN\n");
  const cpuLoop = moduleWat(
    cpuStrings,
    "",
    `
    (call $write_all (i32.const 1) ${cpuStrings.ref("spin")})
    (loop $spin (br $spin))`,
  );

  // Slice 4 Scenario C1: slave writer flooding 100,000 bytes (> 65,536 output cap)
  const floodStrings = new StringTable();
  const outputFlood = moduleWat(
    floodStrings,
    "(local $i i32)",
    `
    ;; Fill 1000-byte chunk at 17000 with 'x' (no newlines so no ONLCR expansion)
    (block $init_done (loop $init
      (br_if $init_done (i32.ge_u (local.get $i) (i32.const 1000)))
      (i32.store8 (i32.add (i32.const 17000) (local.get $i)) (i32.const 120))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $init)))
    (local.set $i (i32.const 0))
    (block $write_done (loop $write_loop
      (br_if $write_done (i32.ge_u (local.get $i) (i32.const 100)))
      (call $write_all (i32.const 1) (i32.const 17000) (i32.const 1000))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $write_loop)))`,
  );

  // Slice 4 Scenario C2: slave switches to raw no-echo mode, waits for VFS /go, then drains until '!' (33)
  const delayedStrings = new StringTable()
    .add("hold", "HOLD\n")
    .add("go", "go")
    .add("done", "DONE\n");
  const delayedReader = moduleWat(
    delayedStrings,
    "(local $lflag i32) (local $got i32) (local $i i32) (local $seenBang i32)",
    `
    (if (call $tty_ioctl (i32.const 0) (i32.const ${TtyIoctl.TCGETS}) (i32.const 16448))
      (then unreachable))
    (local.set $lflag (i32.load (i32.const 16460)))
    ;; Clear ISIG|ICANON|ECHO (1|2|8 = 11 -> ~11 = -12), VMIN=1, VTIME=0
    (i32.store (i32.const 16460) (i32.and (local.get $lflag) (i32.const -12)))
    (i32.store8 (i32.const 16471) (i32.const 1))
    (i32.store8 (i32.const 16470) (i32.const 0))
    (if (call $tty_ioctl (i32.const 0) (i32.const ${TtyIoctl.TCSETS}) (i32.const 16448))
      (then unreachable))
    (call $write_all (i32.const 1) ${delayedStrings.ref("hold")})
    ;; Wait until /go exists in VFS before reading any byte from fd 0
    (block $go_ready (loop $wait_go
      (br_if $go_ready
        (i32.eqz (call $path_filestat_get (i32.const 3) (i32.const 0) ${delayedStrings.ref("go")} (i32.const 18000))))
      (call $sleep_ms (i32.const 5))
      (br $wait_go)))
    ;; Drain fd 0 until sentinel byte '!' (33) is observed
    (block $drained (loop $drain
      (if (call $read_once (i32.const 0) (i32.const 20000) (i32.const 4096)) (then unreachable))
      (local.set $got (i32.load (i32.const 24)))
      (br_if $drained (i32.eqz (local.get $got)))
      (local.set $i (i32.const 0))
      (block $scan_done (loop $scan
        (br_if $scan_done (i32.ge_u (local.get $i) (local.get $got)))
        (if (i32.eq (i32.load8_u (i32.add (i32.const 20000) (local.get $i))) (i32.const 33))
          (then (local.set $seenBang (i32.const 1))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $scan)))
      (br_if $drained (local.get $seenBang))
      (br $drain)))
    (call $write_all (i32.const 1) ${delayedStrings.ref("done")})`,
  );

  return {
    [TTY.hostInteractive]: interactive,
    [TTY.hostCpuLoop]: cpuLoop,
    [TTY.hostOutputFlood]: outputFlood,
    [TTY.hostDelayedReader]: delayedReader,
  };
}

export async function compileTtyGuests(): Promise<TtyGuests> {
  const compiler = await wabt();
  const sources: Record<string, string> = {
    ...buildDuplex(),
    ...buildCtrlC(),
    ...buildGrandchild(),
    ...buildPoll(),
    ...buildHostInteractive(),
  };
  const out: TtyGuests = {};
  for (const [name, wat] of Object.entries(sources)) {
    const parsed = compiler.parseWat(`${name}.wat`, wat);
    try {
      const { buffer } = parsed.toBinary({ log: false, write_debug_names: false });
      out[name] = new Uint8Array(buffer.slice());
    } finally {
      parsed.destroy();
    }
  }
  return out;
}
