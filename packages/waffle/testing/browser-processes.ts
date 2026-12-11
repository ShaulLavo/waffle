import { readdirSync, readFileSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { constants } from "node:os"
import { ESRCH, ProcessHandle } from "./pidfd.js"
import { NO_SESSION_BUS } from "./browser-session-bus.js"

const TAG = "WAFFLE_BROWSER_PROCESS"
const SWITCH = "--waffle-browser-process"
/** How long `describeProcesses` waits for `ps` before abandoning it. */
const DESCRIBE_MS = 2000
/**
 * Task flags (include/linux/sched.h) that mark a thread as inside `do_exit`: `PF_POSTCOREDUMP`
 * (Linux 5.16+), set by `synchronize_group_exit()` on entry, before any wait for a core dump, and
 * `PF_EXITING`, set later by `exit_signals()`.
 */
const TaskFlag = { Exiting: 0x4, PostCoreDump: 0x8 } as const
const LEAVING = TaskFlag.Exiting | TaskFlag.PostCoreDump
/** The `/proc/<pid>/status` line set while the process's memory is being dumped. */
const CORE_DUMPING = /^CoreDumping:\s*1$/m

/** The launch options the tag goes into. */
type Taggable = { env?: Record<string, string | undefined>; args?: string[] }
type Engine = "chromium" | "firefox" | "webkit"

/** Processes that were sent a signal, held until `release()`. */
export interface Signalled {
  /** PIDs of the live processes that were signalled. */
  readonly pids: readonly number[]
  /** Signalled processes that have not exited, and any other live process left in the group. */
  remaining(): Promise<number[]>
  release(): void
}

/**
 * The operating-system processes behind one launched browser. Reading `/proc/<pid>/stat` can
 * block behind a stuck `exec`, so every read after the launch is asynchronous and the caller
 * bounds it.
 */
export interface BrowserProcessTree {
  /** True once the launch found the browser's process group. */
  readonly recorded: boolean
  /** Why recording failed, when it did. The launch itself still succeeds. */
  readonly recordError?: unknown
  /** Live processes in the browser's process group, for a listing. */
  members(): Promise<number[]>
  /**
   * SIGKILLs the browser's processes unless `deadline` (a `performance.now()` time) passed
   * while they were being read. Throws without signalling when live processes remain in the
   * group but the browser can no longer be proven to own it, or when a signal fails.
   */
  kill(deadline?: number): Promise<Signalled>
  /** A process listing for a teardown diagnostic. */
  describe(pids: readonly number[]): Promise<string>
  /** Those of `pids` already in exit (see `inExit`), which end without a signal. */
  exiting(pids: readonly number[]): Promise<number[]>
  /** Watches the browser's groups for their last process to exit, without signalling any. */
  exitWatch(): GroupExit
}

/** One inventory of a watched group. */
export interface GroupExitRound {
  /** Members still running. */
  readonly running: readonly number[]
  /**
   * True only when this inventory and the one before it found no running member and no member
   * not already seen to exit, so nothing a member forked before exiting can be missing.
   */
  readonly settled: boolean
}

/** Repeated inventories of the groups of a browser whose leader is gone. */
export interface GroupExit {
  poll(): Promise<GroupExitRound>
}

/** A browser's first process: it leads the group, and its start time pins its identity. */
export interface BrowserLeader {
  readonly pid: number
  readonly start: string
}

interface Stat {
  readonly parent: number
  readonly group: number
  /** The task's `PF_*` flags. */
  readonly flags: number
  /** Start time in clock ticks since boot: with the PID, it names one process. */
  readonly start: string
}

/** `/proc/<pid>/stat` comes from the kernel's task records and never reads process memory. */
function parseStat(text: string | undefined): Stat | undefined {
  if (!text) return undefined
  // Fields after the parenthesized command: state, ppid, pgrp, ... starttime is field 22.
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
  return {
    parent: Number(fields[1]),
    group: Number(fields[2]),
    flags: Number(fields[6]),
    start: fields[19] ?? "",
  }
}

/**
 * True when a process is already in exit, from its `status` and the `stat` of each of its threads,
 * where an unreadable one has exited: it is writing a core dump, or every thread left is inside
 * `do_exit`. The thread writing a dump is not in `do_exit` yet, so the dump is read from `status`.
 * A process whose main thread exited while another thread runs is not in exit.
 */
export function inExit(status: string, threads: readonly (string | undefined)[]): boolean {
  if (CORE_DUMPING.test(status)) return true
  return threads.every(
    (text) => text === undefined || ((parseStat(text)?.flags ?? 0) & LEAVING) !== 0,
  )
}

/** Reads whether `pid` is in exit. A process or thread gone before its read has exited. */
async function exiting(pid: number): Promise<boolean> {
  const read = (path: string) => readFile(path, "latin1").catch(() => undefined)
  const status = await read(`/proc/${pid}/status`)
  const threads = await readdir(`/proc/${pid}/task`).catch(() => undefined)
  if (status === undefined || threads === undefined) return true
  const stats = await Promise.all(threads.map((task) => read(`/proc/${pid}/task/${task}/stat`)))
  return inExit(status, stats)
}

function readNow(path: string): string | undefined {
  try {
    return readFileSync(path, "latin1")
  } catch {
    return undefined
  }
}

/** Reads stat on the thread pool, so a read stuck behind an `exec` cannot block the caller. */
async function stat(pid: number): Promise<Stat | undefined> {
  return parseStat(await readFile(`/proc/${pid}/stat`, "latin1").catch(() => undefined))
}

function processIds(): number[] {
  if (process.platform !== "linux") return []
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
}

/** PIDs whose stat names `group`. */
async function inGroup(group: number): Promise<number[]> {
  const ids = processIds()
  const stats = await Promise.all(ids.map(stat))
  return ids.filter((_, index) => stats[index]?.group === group)
}

/** True while some thread of `pid` runs; a stat state of `Z` alone does not say so. */
function running(pid: number): boolean {
  const handle = ProcessHandle.open(pid)
  if (!handle) return false
  try {
    return !handle.exited()
  } finally {
    handle.close()
  }
}

/** Processes in `group` that have not exited. */
export async function liveInGroup(group: number): Promise<number[]> {
  return (await inGroup(group)).filter(running)
}

/** This process's children, from every thread's list. */
function children(): number[] {
  if (process.platform !== "linux") return []
  const pids = new Set<number>()
  for (const thread of readdirSync("/proc/self/task")) {
    const text = readNow(`/proc/self/task/${thread}/children`) ?? ""
    for (const pid of text.split(" ").filter(Boolean)) pids.add(Number(pid))
  }
  return Array.from(pids)
}

/**
 * Reading a tag reads the process's memory, which a stuck process can block. Only `record()`
 * reads tags, right after the launch resolved; teardown reads stat alone.
 */
function carries(pid: number, tag: string): boolean {
  if (readNow(`/proc/${pid}/environ`)?.split("\0").includes(`${TAG}=${tag}`)) return true
  // Chromium rewrites its environ and its command line for its process title, so it carries the
  // tag as a switch, and its command line becomes one space-separated string.
  return readNow(`/proc/${pid}/cmdline`)?.split(/[\0 ]/).includes(`${SWITCH}=${tag}`) ?? false
}

/** `pid` as a leader: a running process leading its own group. */
export async function leaderAt(pid: number): Promise<BrowserLeader | undefined> {
  const handle = ProcessHandle.open(pid)
  if (!handle) return undefined
  try {
    const found = await stat(pid)
    if (found?.group !== pid || handle.exited()) return undefined
    return { pid, start: found.start }
  } finally {
    handle.close()
  }
}

/** Our tagged child that leads its own group, read while a pidfd holds it. */
function launchedLeader(pid: number, tag: string): BrowserLeader | undefined {
  const handle = ProcessHandle.open(pid)
  if (!handle) return undefined
  try {
    const found = parseStat(readNow(`/proc/${pid}/stat`))
    if (!found || found.parent !== process.pid || found.group !== pid) return undefined
    return carries(pid, tag) && handle.alive() ? { pid, start: found.start } : undefined
  } finally {
    handle.close()
  }
}

/** True while `pid` is still the process that started at `start` and some thread of it runs. */
async function runningAs(pid: number, start: string): Promise<boolean> {
  const handle = ProcessHandle.open(pid)
  if (!handle) return false
  try {
    return (await stat(pid))?.start === start && !handle.exited()
  } finally {
    handle.close()
  }
}

/**
 * Watches process groups by number, since their leaders are gone. A helper can fork and exit
 * between the scan of `/proc` and the check of its liveness, so a member seen exiting keeps its
 * round unsettled: only a later scan, which begins after that exit, can include every child it
 * forked. A member can also fork and be reaped between the listing of `/proc` and the read of
 * its stat, leaving no trace in that round, so the watch settles only on its second quiet round
 * in a row, whose listing includes that child. This tolerates one such missed handoff, not the
 * same race in both rounds; the browser supervisor stays the final fence. Each process is
 * identified by its PID and start time.
 */
class GroupExitWatch implements GroupExit {
  readonly #exited = new Map<number, string>()
  #quiet = false
  constructor(
    private readonly groups: readonly number[],
    /** Runs between a round's scan and its liveness checks. */
    private readonly scanned: () => void | Promise<void> = () => {},
  ) {}
  async poll(): Promise<GroupExitRound> {
    const ids = processIds()
    const stats = await Promise.all(ids.map(stat))
    const members = ids.flatMap((pid, index) => {
      const found = stats[index]
      return found && this.groups.includes(found.group) ? [{ pid, start: found.start }] : []
    })
    await this.scanned()
    const running: number[] = []
    let exitSeen = false
    for (const { pid, start } of members) {
      if (this.#exited.get(pid) === start) continue
      if (await runningAs(pid, start)) {
        running.push(pid)
        continue
      }
      this.#exited.set(pid, start)
      exitSeen = true
    }
    const quiet = running.length === 0 && !exitSeen
    const settled = quiet && this.#quiet
    this.#quiet = quiet
    return { running, settled }
  }
}

/** True when `found` is `leader`: the same start time, still leading its group. */
function isLeader(found: Stat | undefined, leader: BrowserLeader): boolean {
  return found?.start === leader.start && found.group === leader.pid
}

/** Opens `leader` again: the same PID, start time and group, not yet reaped. */
async function openLeader(leader: BrowserLeader): Promise<ProcessHandle | undefined> {
  const handle = ProcessHandle.open(leader.pid)
  if (!handle) return undefined
  if (isLeader(await stat(leader.pid), leader) && handle.alive()) return handle
  handle.close()
  return undefined
}

/** A running member of `group`, held through a pidfd opened before its stat was read. */
async function openMember(pid: number, group: number): Promise<ProcessHandle | undefined> {
  const handle = ProcessHandle.open(pid)
  if (!handle) return undefined
  let held = false
  try {
    held = (await stat(pid))?.group === group && !handle.exited()
    return held ? handle : undefined
  } finally {
    if (!held) handle.close()
  }
}

function closeAll(handles: readonly ProcessHandle[]): void {
  for (const handle of handles) handle.close()
}

class SignalledGroup implements Signalled {
  constructor(
    private readonly group: number,
    private readonly handles: readonly ProcessHandle[],
  ) {}
  get pids(): number[] {
    return this.handles.map((handle) => handle.pid)
  }
  async remaining(): Promise<number[]> {
    const left = new Set(this.handles.filter((handle) => !handle.exited()).map((h) => h.pid))
    for (const pid of await liveInGroup(this.group)) left.add(pid)
    return Array.from(left)
  }
  release(): void {
    closeAll(this.handles)
  }
}

/**
 * The group's other running members, each held through a pidfd. When one lookup fails, the
 * handles the others opened are closed before the failure is thrown.
 */
async function openOthers(leader: BrowserLeader): Promise<ProcessHandle[]> {
  const pids = (await inGroup(leader.pid)).filter((pid) => pid !== leader.pid)
  const settled = await Promise.allSettled(pids.map((pid) => openMember(pid, leader.pid)))
  const handles = settled
    .map((result) => (result.status === "fulfilled" ? result.value : undefined))
    .filter((handle): handle is ProcessHandle => handle !== undefined)
  const failed = settled.find((result) => result.status === "rejected")
  if (!failed) return handles
  closeAll(handles)
  throw failed.reason
}

/**
 * The leader proves the group is the browser's: a group ID can be reused only after every
 * member has been reaped, the leader included, so while the held leader is unreaped, every
 * process read in its group belongs to the browser. The leader is checked again after the
 * other members are read. A leader whose every thread exited is released, not signalled.
 */
async function provenGroup(leader: BrowserLeader): Promise<ProcessHandle[] | undefined> {
  const anchor = await openLeader(leader)
  if (!anchor) return undefined
  let others: ProcessHandle[] = []
  try {
    others = await openOthers(leader)
    const proven = isLeader(await stat(leader.pid), leader) && anchor.alive()
    if (proven && !anchor.exited()) return [anchor].concat(others)
    anchor.close()
    if (proven) return others
    closeAll(others)
    return undefined
  } catch (error) {
    closeAll([anchor].concat(others))
    throw error
  }
}

/**
 * The browser's leader is gone while processes remain in its group. They cannot be proven to be
 * the browser's, so none was signalled.
 */
export class UnprovenGroupError extends Error {
  constructor(
    readonly leader: number,
    readonly live: readonly number[],
  ) {
    super(
      `Browser leader ${leader} is gone, so processes ${live.join(", ")} in its group cannot be proven to be the browser's; none was signalled`,
    )
  }
}

function sendAll(handles: readonly ProcessHandle[], signal: NodeJS.Signals): string[] {
  return handles
    .map((handle) => ({ pid: handle.pid, error: handle.signal(constants.signals[signal]) }))
    .filter(({ error }) => error !== 0 && error !== ESRCH)
    .map(({ pid, error }) => `${pid}: errno ${error}`)
}

/**
 * Sends `signal` through a pidfd to every running process in `leader`'s group while the leader
 * proves the group is still the browser's. When the leader is gone, an empty group means the
 * browser exited; running processes left in the group are not proven ours, so it throws
 * instead of signalling them. Past `deadline` it signals nothing and throws, and a signal
 * failure other than an exited process also throws.
 */
export async function signalGroup(
  leader: BrowserLeader,
  signal: NodeJS.Signals,
  deadline = Infinity,
): Promise<Signalled> {
  const handles = await provenGroup(leader)
  if (!handles) {
    const live = await liveInGroup(leader.pid)
    if (live.length) throw new UnprovenGroupError(leader.pid, live)
    return new SignalledGroup(leader.pid, [])
  }
  const failures =
    performance.now() > deadline
      ? [`reading the group outlasted its deadline`]
      : sendAll(handles, signal)
  if (!failures.length) return new SignalledGroup(leader.pid, handles)
  closeAll(handles)
  throw new Error(`Cannot send ${signal} to the group of ${leader.pid}: ${failures.join(", ")}`)
}

/** Releases every group in `rounds`, also when one of them throws. */
function joined(rounds: readonly Signalled[]): Signalled {
  return {
    pids: rounds.flatMap((round) => round.pids),
    remaining: async () => {
      const left = await Promise.all(rounds.map((round) => round.remaining()))
      return Array.from(new Set(left.flat()))
    },
    release: () => {
      for (const round of rounds) round.release()
    },
  }
}

/**
 * Playwright starts each browser as our child and as the leader of a new process group, and the
 * browser's helpers (WebKit's network and web processes, Gecko's content processes, Chromium's
 * zygote) stay in that group. A tag in the launch environment, or a no-op switch for Chromium,
 * identifies the browser's leader once the launch resolves; its PID and start time are kept.
 * Teardown proves ownership again through the leader at every use, reads only stat, and signals
 * only through pidfds. Linux only: elsewhere nothing is recorded.
 */
export class LaunchedBrowserProcesses implements BrowserProcessTree {
  readonly tag = crypto.randomUUID()
  #leaders: BrowserLeader[] = []
  recordError: unknown
  get recorded(): boolean {
    return this.#leaders.length > 0
  }
  /**
   * Adds the tag to `options`, and Chromium also gets it as a switch it ignores. The browser is
   * also cut off from the host's session bus.
   */
  options<O extends object>(engine: Engine, options: O & Taggable): O & Taggable {
    const env = {
      ...(options.env ?? process.env),
      [TAG]: this.tag,
      DBUS_SESSION_BUS_ADDRESS: NO_SESSION_BUS,
    }
    if (engine !== "chromium") return { ...options, env }
    const args = (options.args ?? []).concat(`${SWITCH}=${this.tag}`)
    return { ...options, env, args }
  }
  /** Records the launched browser's leader. Call once its launch resolved; it never throws. */
  record(): void {
    try {
      for (const pid of children()) {
        const leader = launchedLeader(pid, this.tag)
        if (leader) this.#leaders.push(leader)
      }
    } catch (error) {
      this.recordError = error
    }
  }
  async members(): Promise<number[]> {
    const groups = await Promise.all(this.#leaders.map((leader) => liveInGroup(leader.pid)))
    return groups.flat()
  }
  async kill(deadline = Infinity): Promise<Signalled> {
    const rounds: Signalled[] = []
    try {
      for (const leader of this.#leaders)
        rounds.push(await signalGroup(leader, "SIGKILL", deadline))
    } catch (error) {
      joined(rounds).release()
      throw error
    }
    return joined(rounds)
  }
  describe(pids: readonly number[]): Promise<string> {
    return describeProcesses(pids)
  }
  async exiting(pids: readonly number[]): Promise<number[]> {
    const leaving = await Promise.all(pids.map(exiting))
    return pids.filter((_, index) => leaving[index])
  }
  exitWatch(): GroupExit {
    return new GroupExitWatch(
      this.#leaders.map((leader) => leader.pid),
      () => this.scanned(),
    )
  }
  /** Runs between an exit watch's scan and its liveness checks. Tests place a fork here. */
  protected scanned(): void | Promise<void> {}
}

/** Launches with a tag and records the browser's leader once the launch resolves. */
export function launchTracked<T, O extends object>(
  engine: Engine,
  options: O & Taggable,
  launch: (options: O & Taggable) => Promise<T>,
): { creation: Promise<T>; processes: LaunchedBrowserProcesses } {
  const tree = new LaunchedBrowserProcesses()
  const creation = launch(tree.options(engine, options)).then((resource) => {
    tree.record()
    return resource
  })
  return { creation, processes: tree }
}

interface DescribeOptions {
  deadlineMs?: number
  command?: string[]
  /** Called with the listing process's PID once it is spawned. */
  spawned?: (pid: number) => void
}

/**
 * `ps --forest` with each process's kernel wait channel. `ps` reads every listed process's
 * memory and can block on a stuck one, so it runs asynchronously; past `deadlineMs` it is killed
 * and abandoned, and the listing says so.
 */
export async function describeProcesses(
  pids: readonly number[],
  { deadlineMs = DESCRIBE_MS, command = ["ps"], spawned }: DescribeOptions = {},
): Promise<string> {
  if (!pids.length) return "(no live processes)"
  const args = ["--forest", "-o", "pid,ppid,pgid,stat,wchan:32,etimes,args", "-p", pids.join(",")]
  let child: ReturnType<typeof Bun.spawn>
  try {
    child = Bun.spawn(command.concat(args), { stdout: "pipe", stderr: "ignore" })
  } catch (error) {
    return `ps failed: ${String(error)}; PIDs ${pids.join(", ")}`
  }
  spawned?.(child.pid)
  const listing = new Response(child.stdout as ReadableStream).text()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), deadlineMs)
  })
  try {
    const text = await Promise.race([listing, late])
    if (text !== undefined) return text.trimEnd()
    child.kill("SIGKILL")
    child.unref()
    void listing.catch(() => {})
    return `ps did not finish within ${deadlineMs} ms; PIDs ${pids.join(", ")}`
  } finally {
    clearTimeout(timer)
  }
}
