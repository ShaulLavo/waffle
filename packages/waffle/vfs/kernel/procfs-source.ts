import { MAIN_IMAGE } from "../../core/control/park-lane.js"
import type { ProcRow, ProcTaskGroup } from "../../proc/directory/procfs-rows.js"
import { ProcLoad } from "./proc-load.js"
import { workerClock, type KernelClock } from "./kernel-clock.js"
import type { TtyTableView } from "../../proc/tty/table.js"
import type { ExecutionActivity, ExecutionCounts } from "../transport/execution-activity.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { ProcfsHooks, ProcfsLookup } from "../procfs.js"
import type { ProcfsProcessSnapshot } from "../procfs-files.js"
import type { CallerContext } from "../types.js"
import type { FsContext, FsContextTable } from "./process-table.js"
import { NO_TASK } from "./task-binding.js"

type ProcRows = typeof import("../../proc/directory/procfs-rows.js")

const utf8Encoder = new TextEncoder()
const EMPTY_BYTES = new Uint8Array(0)
/** Continuous thread churn cannot pin the filesystem Worker in a synchronous read. */
const MAX_CAPTURE_ATTEMPTS = 8

/** What `status` names a process by: kept past its context's exit for as long as it is a zombie. */
export interface ProcIdentity {
  readonly taskPid: number
  readonly comm: Uint8Array
  readonly uid: number
  readonly gid: number
  /** The process's start time, in kernel-clock milliseconds since boot. */
  readonly started: number
}

/** Where a row's files come from: a live context, a kept identity, or neither. */
interface RowView {
  /** The context whose image the row shows, while it is live. */
  readonly context?: FsContext
  readonly identity?: ProcIdentity
  /** The context the view comes from, which versions the row's files. */
  readonly version: number
  /** The row shows its parent's view: its own context has no record yet. */
  readonly borrowed: boolean
}

/**
 * `/proc`'s view: the process owner's rows say which processes exist, how they relate and what
 * state they are in; the filesystem context each row names supplies the image and descriptors.
 * Each root's process directory is mapped here read-only while the root lives.
 */
export class ProcfsSource implements ProcfsHooks {
  /** Final CPU counts by slot. Each retired root folds into the same bounded array. */
  private readonly retiredTicks: number[] = []
  private readonly load: ProcLoad
  private readonly directories = new Map<number, SharedArrayBuffer>()
  /** Loaded with the first root, so a page that runs no process never loads it. */
  private rows: ProcRows | undefined
  /**
   * @param left Identity only, without descriptors. A published leader names the context
   * of its zombie. Before publication a fork reservation holds the child's pid instead.
   */
  constructor(
    private readonly contexts: FsContextTable,
    private readonly left = new Map<number, ProcIdentity>(),
    private readonly ttyTables?: ReadonlyMap<number, TtyTableView>,
    clock: KernelClock = workerClock,
    private readonly activity?: Pick<ExecutionActivity, "counts" | "taskParked">,
  ) {
    this.load = new ProcLoad(clock, () => this.taskCounts().running)
    contexts.onContextLeaving((proc) => this.keepLeaving(proc))
  }

  /** Map `root`'s process directory, or drop it with `null`. */
  async setDirectory(root: number, directory: SharedArrayBuffer | null): Promise<void> {
    const previous = this.directories.get(root)
    if (previous && previous !== directory) this.rows?.addSlotTicks(previous, this.retiredTicks)
    if (!directory) {
      this.directories.delete(root)
      if (!this.directories.size) this.load.stop()
      return
    }
    // Mapped before the first load yields, so a drop that arrives meanwhile is never undone.
    this.directories.set(root, directory)
    this.rows ??= await import("../../proc/directory/procfs-rows.js")
    if (this.directories.size) this.load.start()
  }

  /** Drop every mapping, as the kernel Worker stops. */
  clear(): void {
    this.load.stop()
    this.retiredTicks.length = 0
    this.directories.clear()
    this.left.clear()
  }

  cpuTicks(cpus: number): number[] {
    const ticks = Array<number>(cpus).fill(0)
    for (const [slot, count] of this.retiredTicks.entries()) {
      const cpu = slot % cpus
      ticks[cpu] = ticks[cpu]! + count
    }
    for (const directory of this.directories.values())
      this.rows?.addSlotTicks(directory, ticks, cpus)
    return ticks
  }

  loadAverages(): string {
    return this.load.read()
  }

  taskCounts(): ExecutionCounts {
    const totals = { running: 0, tasks: 0 }
    if (!this.rows) return totals
    const active = this.activity?.counts()
    for (const directory of this.directories.values()) {
      for (const row of this.rows.captureProcRows(directory, true)) {
        const images =
          row.state === this.rows.ProcState.ZOMBIE ? undefined : active?.get(row.context)
        totals.tasks += images?.tasks ?? 1
        if (row.state === this.rows.ProcState.RUNNING) totals.running += images?.running ?? 0
      }
    }
    return totals
  }

  listPids(): readonly number[] {
    const rows = this.rows
    if (!rows) return []
    return Array.from(this.directories.values()).flatMap((directory) => {
      // One walk of the table per listing; a borrowed view finds its parent in the same capture.
      const captured = rows.captureProcRows(directory)
      const byPid = new Map(captured.map((row) => [row.pid, row]))
      return captured
        .filter((row) => this.viewOf(rows, row, (pid) => byPid.get(pid)) !== undefined)
        .map((row) => row.pid)
    })
  }

  lastPid(): number {
    return this.contexts.lastTaskPid()
  }

  selfPid(caller: CallerContext): number | undefined {
    const proc = this.contexts.getProcess(caller.contextKey)
    return proc && proc.taskPid !== NO_TASK ? proc.taskPid : undefined
  }

  setComm(caller: CallerContext, pid: number, bytes: Uint8Array, task?: boolean): void {
    const target = this.getProcess(pid, { caller, task })
    if (!target) throw new VfsErrnoError(Errno.ESRCH, "Process was reaped")
    const writer = this.contexts.getProcess(caller.contextKey)
    if (writer?.taskPid !== target.pid) {
      throw new VfsErrnoError(Errno.EINVAL, "Cannot rename another process")
    }
    if (target.zombie || target.image !== writer.contextKey) {
      throw new VfsErrnoError(Errno.ESRCH, "Process image has exited")
    }
    this.contexts.setComm(writer.context, bytes)
  }

  getProcess(pid: number, lookup: ProcfsLookup = {}): ProcfsProcessSnapshot | undefined {
    const rows = this.rows
    if (!rows) return undefined
    const { caller, task } = lookup
    const fork = caller && this.contexts.activeForkCaller(caller.contextKey, pid)
    const anchor = fork?.parent.taskPid ?? pid
    // The private child is its own sole task. Only a published tid needs a group lookup.
    const member = task === true && !fork
    for (const directory of this.directories.values()) {
      for (let attempt = 0; ; attempt++) {
        const row = rows.captureProcRow(directory, anchor, member)
        if (!row) break
        const state = this.taskState(rows, row, lookup, fork?.child)
        const snapshot = this.render(rows, directory, row, fork, state)
        const current = this.taskState(rows, row, lookup, fork?.child)
        if (state === current && rows.procRowCurrent(directory, row)) return snapshot
        if (attempt + 1 === MAX_CAPTURE_ATTEMPTS)
          throw new VfsErrnoError(Errno.EAGAIN, "Process changed during every capture")
      }
    }
    return undefined
  }

  /** Exit and group stops win. Only a running row can sleep in an ordinary wait. */
  private taskState(
    rows: ProcRows,
    row: ProcTaskGroup,
    lookup: ProcfsLookup,
    child?: FsContext,
  ): ProcRow["state"] {
    if (!lookup.sampleState || !this.activity || row.state !== rows.ProcState.RUNNING)
      return row.state
    // A borrowed program never supplies activity. A private child has its own active context.
    const context = this.contexts.getProcess(child?.context ?? row.taskContext)
    if (!context || context.taskPid !== (child?.taskPid ?? row.taskRow)) return row.state
    const secondary = row.tid === row.taskRow ? MAIN_IMAGE : row.tid
    const parked = this.activity.taskParked(context.context, secondary, lookup.caller?.signal)
    return parked ? rows.ProcState.SLEEPING : row.state
  }

  /**
   * One synchronous render from a row capture and the view it names, or none while the row has
   * nothing to show. It never waits: a child the page has not attached yet shows its parent.
   */
  private render(
    rows: ProcRows,
    directory: SharedArrayBuffer,
    anchor: ProcTaskGroup,
    fork: ReturnType<FsContextTable["activeForkCaller"]>,
    state: ProcRow["state"],
  ): ProcfsProcessSnapshot | undefined {
    // The child inherits membership and run state, but has its own image and descriptors.
    if (fork && (anchor.context !== fork.parent.context || anchor.state === rows.ProcState.ZOMBIE))
      return undefined
    const row = fork
      ? {
          ...anchor,
          pid: fork.child.taskPid,
          tids: [fork.child.taskPid],
          ppid: anchor.pid,
          context: fork.child.context,
          // The child borrows the parent's execution image until exec, never its CPU history.
          userTicks: 0,
          childTicks: 0,
        }
      : anchor
    const view = this.viewOf(rows, row, (pid) => rows.captureProcRow(directory, pid))
    if (!view) return undefined
    const zombie = row.state === rows.ProcState.ZOMBIE
    const { context, identity } = view
    const image = context?.image
    return {
      pid: row.pid,
      tids: row.tids,
      ppid: row.ppid,
      pgid: row.pgid,
      sid: row.sid,
      state,
      userTicks: row.userTicks,
      childTicks: row.childTicks,
      memoryPages: zombie ? 0 : row.memoryPages,
      terminal: this.terminal(rows, directory, row, view),
      zombie,
      uid: identity?.uid ?? 0,
      gid: identity?.gid ?? 0,
      image: BigInt(view.version),
      comm: identity?.comm ?? EMPTY_BYTES,
      started: identity?.started ?? 0,
      cmdline: image?.cmdline ?? EMPTY_BYTES,
      ...(image?.exePath ? { exePath: image.exePath } : {}),
      // A borrowed view names its parent's program, never its parent's descriptors.
      fds:
        context && !zombie && !view.borrowed
          ? context.fds.listEntries().map((entry) => ({
              fd: entry.fd,
              access: entry.ofd.access,
              label: utf8Encoder.encode(entry.ofd.label),
            }))
          : [],
    }
  }

  /**
   * What `row` shows: its own context, live or kept past its exit. A row with no record of its
   * own yet shows its parent's, as a Linux child shows its parent's image between `clone` and
   * `execve`: a spawned child before the page attaches its lane.
   * That view also shows the parent's start time until the child's own record
   * is published. The parent word is written once, at publication, so it names the spawner. With no live
   * parent, such as a root before the owner binds its context, the row is not shown yet.
   */
  private viewOf(
    rows: ProcRows,
    row: ProcRow,
    rowOf: (pid: number) => ProcRow | undefined,
  ): RowView | undefined {
    const own = this.contextOf(rows, row.context)
    if (own)
      return { context: own, identity: identityOf(own), version: row.context, borrowed: false }
    // A context that already left still names its zombie; its descriptors are gone.
    const kept = this.left.get(row.context)
    if (kept) return { identity: kept, version: row.context, borrowed: false }
    const parentRow = rowOf(row.ppid)
    const parent = parentRow ? this.contextOf(rows, parentRow.context) : undefined
    if (!parentRow || !parent) return undefined
    return {
      context: parent,
      identity: identityOf(parent),
      version: parentRow.context,
      borrowed: true,
    }
  }

  private terminal(
    rows: ProcRows,
    directory: SharedArrayBuffer,
    row: ProcRow,
    view: RowView,
  ): ProcfsProcessSnapshot["terminal"] {
    if (row.ttySlot === undefined) return undefined
    let context = view.version
    if (row.state === rows.ProcState.ZOMBIE) {
      // The child's filesystem context has left. Its live session leader still maps the table.
      if (row.pid === row.sid) return undefined
      const leader = rows.captureProcRow(directory, row.sid)
      if (!leader || leader.state === rows.ProcState.ZOMBIE || leader.ttySlot !== row.ttySlot)
        return undefined
      context = leader.context
    }
    const group = this.ttyTables?.get(context)?.foregroundGroup(row.ttySlot, row.sid)
    return group === undefined ? undefined : { slot: row.ttySlot, foreground: group }
  }

  private contextOf(rows: ProcRows, context: number): FsContext | undefined {
    return context === rows.NO_CONTEXT ? undefined : this.contexts.getProcess(context)
  }

  /**
   * Keep an identity while a published leader names its context or a reservation holds its
   * pid. The kernel sees neither the reap nor the reservation release. The next context exit
   * sweeps both, so the map stays bounded by the directory rows.
   */
  private keepLeaving(proc: Readonly<FsContext>): void {
    const rows = this.rows
    if (!rows) return
    this.left.set(proc.context, identityOf(proc))
    const named = new Set<number>()
    const reserved = new Set<number>()
    for (const directory of this.directories.values())
      rows.collectProcIdentities(directory, named, reserved)
    for (const [context, identity] of this.left) {
      if (!named.has(context) && !reserved.has(identity.taskPid)) this.left.delete(context)
    }
  }
}

function identityOf(proc: Readonly<FsContext>): ProcIdentity {
  return {
    taskPid: proc.taskPid,
    comm: proc.image?.comm ?? EMPTY_BYTES,
    uid: proc.caller.uid,
    gid: proc.caller.gid,
    started: proc.started,
  }
}
