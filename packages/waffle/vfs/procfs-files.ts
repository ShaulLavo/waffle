import type { OpenOptions } from "./types.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { clockTicks } from "../core/control/clock-ticks.js"
import { ptsDeviceNumber } from "../core/filesystem.js"
import { concatBytes } from "./bytes.js"
import type { ProcState } from "../proc/directory/procfs-rows.js"

/**
 * What a `/proc/<pid>` file renders from: one consistent snapshot of the process. The byte
 * layouts below follow Linux's `fs/proc/array.c` and `fs/proc/base.c`.
 */
export interface ProcfsProcessSnapshot {
  readonly pid: number
  readonly tids: readonly number[]
  readonly ppid: number
  readonly pgid: number
  readonly sid: number
  readonly state: ProcState
  /** Exited and not yet reaped: the descriptor table is empty. */
  readonly zombie: boolean
  readonly uid: number
  readonly gid: number
  /** Changes when the process runs a new image; versions its files' contents. */
  readonly image: bigint
  /** The name's bytes as the process set them; `status` escapes them as it prints. */
  readonly comm: Uint8Array
  readonly cmdline: Uint8Array
  /** When the process started, in kernel-clock milliseconds since boot. */
  readonly started: number
  /** Linear memory in Wasm pages. Zero for a zombie or an image with no sample. */
  readonly memoryPages: number
  readonly userTicks: number
  readonly childTicks: number
  readonly terminal: { readonly slot: number; readonly foreground: number } | undefined
  /** Absent until the image resolves, or for a program with no file: then there is no `exe`. */
  readonly exePath?: Uint8Array
  readonly fds: readonly {
    readonly fd: number
    readonly access: OpenOptions["access"]
    readonly label: Uint8Array
  }[]
}

const utf8Encoder = new TextEncoder()
const STATUS_NAME_FIELD = utf8Encoder.encode("Name:\t")
const BYTE_NEWLINE = 0x0a
const BYTE_BACKSLASH = 0x5c
const BYTE_LETTER_N = 0x6e
const NEWLINE = Uint8Array.of(BYTE_NEWLINE)

/** A normal task's `task_prio` and `task_nice`, as `stat` prints them. */
const NORMAL_PRIORITY = 20
const NORMAL_NICE = 0
/** Non-leader tasks do not signal the parent on exit. */
const NO_EXIT_SIGNAL = -1
/** `RLIM_INFINITY` as `stat` prints an unlimited resident-set limit. */
const RLIM_INFINITY = 18446744073709551615n
/** No controlling terminal: `stat` prints `tty_nr` 0 and `tpgid` -1. */
const NO_TTY = 0
const NO_TTY_PROCESS_GROUP = -1
/**
 * Linux's `SIGCHLD`, the signal a process's exit sends its parent: `stat`'s `exit_signal`. The
 * process layer names it too, but `/proc` sits below that layer.
 */
const EXIT_SIGNAL_SIGCHLD = 17
/** Without CPU accounting, a task runs on the first CPU. */
const FIRST_CPU = 0
/**
 * `stat` fields a Waffle process has no source for: page faults, system CPU times, code and stack
 * addresses, signal masks, swap and scheduling counters. Linux prints 0 for those it hides.
 */
const UNKNOWN = 0

/**
 * `ProcState.RUNNING`. The value is restated, typed against it, because importing it would load
 * the process rows module with the kernel instead of when `/proc` first reads a row.
 */
const RUNNING: ProcState = "R"
/** Linux's words for each state letter in `status`. */
const STATE_NAMES: Readonly<Record<ProcState, string>> = {
  R: "running",
  S: "sleeping",
  T: "stopped",
  Z: "zombie",
}

/** `status`, as Linux's `proc_pid_status` prints the fields Waffle has. */
export function renderStatus(proc: ProcfsProcessSnapshot, tid = proc.pid): Uint8Array {
  const rest =
    `\nState:\t${proc.state} (${STATE_NAMES[proc.state]})\n` +
    `Tgid:\t${proc.pid}\n` +
    `Pid:\t${tid}\n` +
    `PPid:\t${proc.ppid}\n` +
    `Uid:\t${proc.uid}\t${proc.uid}\t${proc.uid}\t${proc.uid}\n` +
    `Gid:\t${proc.gid}\t${proc.gid}\t${proc.gid}\t${proc.gid}\n` +
    `NSpgid:\t${proc.pgid}\n` +
    `NSsid:\t${proc.sid}\n` +
    `Threads:\t${proc.tids.length}\n`
  return concatBytes([STATUS_NAME_FIELD, escapeComm(proc.comm), utf8Encoder.encode(rest)])
}

/**
 * `stat`: Linux's `do_task_stat` line of 52 fields. The name goes between parentheses unescaped,
 * so a reader splits the line after the last `)`. Fields Waffle has no source for print 0.
 */
export function renderStat(proc: ProcfsProcessSnapshot, tid = proc.pid): Uint8Array {
  // `wchan` is 1 for a task that is not running, as Linux reports it to the task's owner.
  const waiting = isRunning(proc) ? 0 : 1
  const fields: readonly (number | bigint)[] = [
    proc.ppid,
    proc.pgid,
    proc.sid,
    proc.terminal ? Number(ptsDeviceNumber(proc.terminal.slot)) : NO_TTY,
    proc.terminal?.foreground ?? NO_TTY_PROCESS_GROUP,
  ].concat(
    // flags, minflt, cminflt, majflt, cmajflt
    Array<number>(5).fill(UNKNOWN),
    // utime, stime, cutime, cstime. Active wall time has no user/kernel split.
    [proc.userTicks, UNKNOWN, proc.childTicks, UNKNOWN],
    [NORMAL_PRIORITY, NORMAL_NICE, proc.tids.length, UNKNOWN, clockTicks(proc.started)],
    // vsize in bytes, rss in the pages sysconf(_SC_PAGESIZE) reports.
    [proc.memoryPages * PAGE_BYTES, proc.memoryPages],
  )
  const tail: readonly (number | bigint)[] = [RLIM_INFINITY].concat(
    // startcode, endcode, startstack, kstkesp, kstkeip, signal, blocked, sigignore, sigcatch
    Array<bigint>(9).fill(0n),
    [
      BigInt(waiting),
      0n,
      0n,
      BigInt(tid === proc.pid ? EXIT_SIGNAL_SIGCHLD : NO_EXIT_SIGNAL),
      BigInt(FIRST_CPU),
    ],
    // rt_priority, policy, delayacct_blkio_ticks, guest_time, cguest_time, seven mm addresses,
    // exit_code.
    Array<bigint>(13).fill(0n),
  )
  const numbers = fields.concat(tail).join(" ")
  return concatBytes([
    utf8Encoder.encode(`${tid} (`),
    proc.comm,
    utf8Encoder.encode(`) ${proc.state} ${numbers}\n`),
  ])
}

/** Like gVisor's task_files.go, statmData.Generate leaves the five unknown counts at zero. */
export function renderStatm(proc: ProcfsProcessSnapshot): Uint8Array {
  const pages = proc.memoryPages
  return utf8Encoder.encode(`${pages} ${pages} 0 0 0 0 0\n`)
}

/** `comm`: the name unescaped and a newline, as Linux's `comm_show` prints it. */
export function renderComm(proc: ProcfsProcessSnapshot): Uint8Array {
  return concatBytes([proc.comm, NEWLINE])
}

/** The state letter used by `wchan`. Load counts executing lanes separately. */
function isRunning(proc: ProcfsProcessSnapshot): boolean {
  return proc.state === RUNNING
}

/**
 * `comm` as Linux's `proc_task_name` prints it: a newline as `\n` and a backslash as `\\`, so
 * a name can never start a line of its own, and every other byte raw.
 */
function escapeComm(comm: Uint8Array): Uint8Array {
  const out: number[] = []
  for (const byte of comm) {
    if (byte === BYTE_NEWLINE) out.push(BYTE_BACKSLASH, BYTE_LETTER_N)
    else if (byte === BYTE_BACKSLASH) out.push(BYTE_BACKSLASH, BYTE_BACKSLASH)
    else out.push(byte)
  }
  return Uint8Array.from(out)
}
