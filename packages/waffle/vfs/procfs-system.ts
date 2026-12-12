import { bytesEqual } from "./bytes.js"
import { clockTicks, MS_PER_SECOND, CLOCK_TICKS_PER_SECOND } from "../core/control/clock-ticks.js"
import type { KernelClock } from "./kernel/kernel-clock.js"
import type { InodeId } from "./types.js"
import { NodeKinds } from "../core/node-kinds.js"

/**
 * `/proc`'s machine-wide files, which name no process. Their layouts follow Linux's
 * `fs/proc/{uptime,loadavg,stat,meminfo}.c`, x86's `show_cpuinfo` and the `kernel` sysctl table.
 */

/** What the machine-wide files report. The clock and reserved byte count are live. */
export interface ProcfsSystem {
  /** The clock process start times are stamped with: `uptime` and `btime` read it too. */
  readonly clock: KernelClock
  readonly cpus: number
  readonly memoryBytes: number
  readonly reservedBytes?: () => number
  /** One past the largest pid the kernel issues, as Linux's `pid_max`. */
  readonly pidMax: number
  /** The release `uname` reports. */
  readonly release: string
}

/** The processes `/proc` lists now, as the machine-wide files count them. */
export interface ProcfsTally {
  /** Execution tasks, including parked threads and one entry per zombie. */
  readonly processes: number
  readonly running: number
  /**
   * The last pid issued, which never goes down. Pids are issued in order from 1 and never
   * reused, so it is also the count of processes created since boot.
   */
  readonly lastPid: number
}

const BYTES_PER_KB = 1024
const MS_PER_CENTISECOND = MS_PER_SECOND / CLOCK_TICKS_PER_SECOND
const CENTISECONDS_PER_SECOND = 100
/** Linux's `NR_SOFTIRQS`: `/proc/stat`'s `softirq` line counts each kind after the total. */
const SOFTIRQ_KINDS = 10
/** `/proc/stat` CPU columns after `idle`: iowait, irq, softirq, steal, guest and guest_nice. */
const CPU_COLUMNS_AFTER_IDLE = 6
/** `meminfo`'s label column, colon included, as Linux's `show_val_kb` pads it. */
const MEMINFO_LABEL_WIDTH = 16
const MEMINFO_VALUE_WIDTH = 8

/** `/proc` itself: its own inode and `/proc/self`'s. Inodes that name no process have pid 0. */
export const INO_ROOT = 1n
export const INO_SELF = 2n
const INO_SYS = 3n
const INO_SYS_KERNEL = 4n
const INO_CPUINFO = 5n
const INO_LOADAVG = 6n
const INO_MEMINFO = 7n
const INO_STAT = 8n
const INO_UPTIME = 9n
const INO_OSRELEASE = 10n
const INO_PID_MAX = 11n

/** Each system file reads only the counters it needs. */
export interface ProcfsCounters {
  tasks(): ProcfsTally
  loadAverages(): string
  cpuTicks(): readonly number[]
  readonly idleMs: number[]
}

type SystemRender = (system: ProcfsSystem, counters: ProcfsCounters) => string

/** One machine-wide entry, by its inode. */
export interface SystemEntry {
  readonly ino: InodeId
  readonly parent: InodeId
  readonly name: Uint8Array
  readonly kind: typeof NodeKinds.DIRECTORY | typeof NodeKinds.FILE
  readonly mode: number
  /** A Linux `seq_file`, whose `seq_lseek` refuses `SEEK_END`; sysctl files are not. */
  readonly sequence: boolean
  readonly render?: SystemRender
}

const utf8Encoder = new TextEncoder()

function directory(ino: InodeId, parent: InodeId, name: string): SystemEntry {
  const shape = { kind: NodeKinds.DIRECTORY, mode: 0o555, sequence: false } as const
  return { ino, parent, name: utf8Encoder.encode(name), ...shape }
}

function file(
  ino: InodeId,
  parent: InodeId,
  name: string,
  shape: { readonly mode: number; readonly sequence: boolean },
  render: SystemRender,
): SystemEntry {
  return { ino, parent, name: utf8Encoder.encode(name), kind: NodeKinds.FILE, ...shape, render }
}

/** `proc_create_single`'s files: read-only `seq_file`s. */
const SEQUENCE_FILE = { mode: 0o444, sequence: true } as const
/** A read-only sysctl. */
const SYSCTL = { mode: 0o444, sequence: false } as const
/** Linux lets root write this sysctl; Waffle keeps it read-only, so the write fails EROFS. */
const ROOT_SYSCTL = { mode: 0o644, sequence: false } as const

/** Every machine-wide entry; each directory lists its children in name order. */
const SYSTEM_ENTRIES: readonly SystemEntry[] = [
  file(INO_CPUINFO, INO_ROOT, "cpuinfo", SEQUENCE_FILE, renderCpuinfo),
  file(INO_LOADAVG, INO_ROOT, "loadavg", SEQUENCE_FILE, renderLoadavg),
  file(INO_MEMINFO, INO_ROOT, "meminfo", SEQUENCE_FILE, renderMeminfo),
  file(INO_STAT, INO_ROOT, "stat", SEQUENCE_FILE, renderSystemStat),
  directory(INO_SYS, INO_ROOT, "sys"),
  file(INO_UPTIME, INO_ROOT, "uptime", SEQUENCE_FILE, renderUptime),
  directory(INO_SYS_KERNEL, INO_SYS, "kernel"),
  file(INO_OSRELEASE, INO_SYS_KERNEL, "osrelease", SYSCTL, (system) => `${system.release}\n`),
  file(INO_PID_MAX, INO_SYS_KERNEL, "pid_max", ROOT_SYSCTL, (system) => `${system.pidMax}\n`),
]
const ENTRIES_BY_INO = new Map(SYSTEM_ENTRIES.map((entry) => [entry.ino, entry]))

/** The machine-wide entry `ino` names, if any. */
export function systemEntry(ino: InodeId): SystemEntry | undefined {
  return ENTRIES_BY_INO.get(ino)
}

/** The entry `name` names in the machine-wide directory `parent`. */
export function systemChild(parent: InodeId, name: Uint8Array): SystemEntry | undefined {
  return SYSTEM_ENTRIES.find((entry) => entry.parent === parent && bytesEqual(entry.name, name))
}

/** The entries of the machine-wide directory `parent`, in name order. */
export function systemChildren(parent: InodeId): readonly SystemEntry[] {
  return SYSTEM_ENTRIES.filter((entry) => entry.parent === parent)
}

/** Seconds with two decimals, as `uptime` and `loadavg` print them. */
function centiseconds(ms: number): string {
  const total = Math.floor(ms / MS_PER_CENTISECOND)
  const fraction = String(total % CENTISECONDS_PER_SECOND).padStart(2, "0")
  return `${Math.floor(total / CENTISECONDS_PER_SECOND)}.${fraction}`
}

/** Delayed activity reports consume future idle capacity. Never retract reported idle time. */
function cpuUsage(counters: ProcfsCounters, up: number): readonly number[] {
  const ticks = counters.cpuTicks()
  for (let cpu = 0; cpu < ticks.length; cpu++) {
    const remaining = up - ticks[cpu]! * MS_PER_CENTISECOND
    counters.idleMs[cpu] = Math.max(counters.idleMs[cpu] ?? 0, remaining)
  }
  return ticks
}

function renderUptime(system: ProcfsSystem, counters: ProcfsCounters): string {
  const up = system.clock.sinceBoot()
  cpuUsage(counters, up)
  const idle = counters.idleMs.reduce((sum, ms) => sum + ms, 0)
  return `${centiseconds(up)} ${centiseconds(idle)}\n`
}

function renderLoadavg(_system: ProcfsSystem, counters: ProcfsCounters): string {
  const { running, processes, lastPid } = counters.tasks()
  return `${counters.loadAverages()} ${running}/${processes} ${lastPid}\n`
}

function cpuLine(label: string, user: number, idle: number): string {
  const after = Array<number>(CPU_COLUMNS_AFTER_IDLE).fill(0).join(" ")
  return `${label} ${user} 0 0 ${idle} ${after}\n`
}

/** Machine CPU totals sum the same tick counts that each virtual CPU prints. */
function renderSystemStat(system: ProcfsSystem, counters: ProcfsCounters): string {
  const up = system.clock.sinceBoot()
  const { running, lastPid } = counters.tasks()
  let user = 0
  let idle = 0
  const perCpu = cpuUsage(counters, up).map((ticks, cpu) => {
    const available = clockTicks(counters.idleMs[cpu]!)
    user += ticks
    idle += available
    return cpuLine(`cpu${cpu}`, ticks, available)
  })
  const softirq = Array<number>(SOFTIRQ_KINDS + 1)
    .fill(0)
    .join(" ")
  return (
    cpuLine("cpu ", user, idle) +
    perCpu.join("") +
    "intr 0\n" +
    "ctxt 0\n" +
    `btime ${Math.floor(system.clock.bootEpochMs / MS_PER_SECOND)}\n` +
    `processes ${lastPid}\n` +
    `procs_running ${running}\n` +
    "procs_blocked 0\n" +
    `softirq ${softirq}\n`
  )
}

function meminfoLine(label: string, bytes: number): string {
  const kb = String(Math.floor(bytes / BYTES_PER_KB)).padStart(MEMINFO_VALUE_WIDTH)
  return `${`${label}:`.padEnd(MEMINFO_LABEL_WIDTH)}${kb} kB\n`
}

/** The `meminfo` fields after the totals, in Linux's order; none has a source yet. */
const UNCOUNTED_MEMORY = [
  "Buffers",
  "Cached",
  "SwapCached",
  "Active",
  "Inactive",
  "SwapTotal",
  "SwapFree",
  "Shmem",
  "Slab",
  "SReclaimable",
  "SUnreclaim",
] as const

/** Sample once per rendering. Without a reclaim estimate, available equals free. */
function renderMeminfo(system: ProcfsSystem): string {
  const total = system.memoryBytes
  const free = Math.max(0, total - (system.reservedBytes?.() ?? 0))
  const totals = [
    meminfoLine("MemTotal", total),
    meminfoLine("MemFree", free),
    meminfoLine("MemAvailable", free),
  ]
  const rest = UNCOUNTED_MEMORY.map((label) => meminfoLine(label, 0))
  return totals.concat(rest).join("")
}

/** `cpuinfo`: one block per CPU. The browser reports a count of CPUs, nothing about them. */
function renderCpuinfo(system: ProcfsSystem): string {
  return Array.from({ length: system.cpus }, (_, cpu) => `processor\t: ${cpu}\n\n`).join("")
}
