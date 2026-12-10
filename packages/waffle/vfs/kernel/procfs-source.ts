import type { ProcfsHooks, ProcfsProcessSnapshot } from "../procfs.js";
import type { CallerContext } from "../types.js";
import type { FsContext, FsContextTable } from "./process-table.js";
import { NO_TASK } from "./task-binding.js";

type ProcRows = typeof import("../../proc/directory/procfs-rows.js");
type ProcRow = import("../../proc/directory/procfs-rows.js").ProcRow;

const utf8Encoder = new TextEncoder();
const EMPTY_BYTES = new Uint8Array(0);

/** What `status` names a process by: kept past its context's exit for as long as it is a zombie. */
export interface ProcIdentity {
  readonly comm: Uint8Array;
  readonly uid: number;
  readonly gid: number;
}

/** Where a row's files come from: a live context, a kept identity, or neither. */
interface RowView {
  /** The context whose image the row shows, while it is live. */
  readonly context?: FsContext;
  readonly identity?: ProcIdentity;
  /** The context the view comes from, which versions the row's files. */
  readonly version: number;
  /** The row shows its parent's view: its own context has no record yet. */
  readonly borrowed: boolean;
}

/**
 * `/proc`'s view: the process owner's rows say which processes exist, how they relate and what
 * state they are in; the filesystem context each row names supplies the image and descriptors.
 * Each root's process directory is mapped here read-only while the root lives.
 */
export class ProcfsSource implements ProcfsHooks {
  private readonly directories = new Map<number, SharedArrayBuffer>();
  /** Loaded with the first root, so a page that runs no process never loads it. */
  private rows: ProcRows | undefined;
  /**
   * @param left The identities of contexts that left while a row still names them. A process
   * frees its descriptors at exit but, as Linux keeps `comm` and credentials until reap, its
   * zombie keeps its name. Each context exit drops the entries no row names any more, so the map
   * never holds more than the rows plus the context that just left.
   */
  constructor(
    private readonly contexts: FsContextTable,
    private readonly left = new Map<number, ProcIdentity>(),
  ) {
    contexts.onContextLeaving((proc) => this.keepLeaving(proc));
  }

  /** Map `root`'s process directory, or drop it with `null`. */
  async setDirectory(root: number, directory: SharedArrayBuffer | null): Promise<void> {
    if (!directory) {
      this.directories.delete(root);
      return;
    }
    // Mapped before the first load yields, so a drop that arrives meanwhile is never undone.
    this.directories.set(root, directory);
    this.rows ??= await import("../../proc/directory/procfs-rows.js");
  }

  /** Drop every mapping, as the kernel Worker stops. */
  clear(): void {
    this.directories.clear();
    this.left.clear();
  }

  listPids(): readonly number[] {
    const rows = this.rows;
    if (!rows) return [];
    return Array.from(this.directories.values()).flatMap((directory) =>
      rows.procRowPids(directory).filter((pid) => {
        const row = rows.captureProcRow(directory, pid);
        return row !== undefined && this.viewOf(rows, directory, row) !== undefined;
      }),
    );
  }

  selfPid(caller: CallerContext): number | undefined {
    const proc = this.contexts.getProcess(caller.contextKey);
    return proc && proc.taskPid !== NO_TASK ? proc.taskPid : undefined;
  }

  getProcess(pid: number): ProcfsProcessSnapshot | undefined {
    const rows = this.rows;
    if (!rows) return undefined;
    for (const directory of this.directories.values()) {
      const first = rows.captureProcRow(directory, pid);
      if (!first) continue;
      const snapshot = this.render(rows, directory, first);
      if (rows.procRowCurrent(directory, first)) return snapshot;
      // The row moved while it was read: render once more from a fresh capture. Only a row that
      // is gone, or not yet shown, answers nothing.
      const second = rows.captureProcRow(directory, pid);
      return second ? this.render(rows, directory, second) : undefined;
    }
    return undefined;
  }

  /**
   * One synchronous render from a row capture and the view it names, or none while the row has
   * nothing to show. It never waits: a child the page has not attached yet shows its parent.
   */
  private render(
    rows: ProcRows,
    directory: SharedArrayBuffer,
    row: ProcRow,
  ): ProcfsProcessSnapshot | undefined {
    const view = this.viewOf(rows, directory, row);
    if (!view) return undefined;
    const zombie = row.state === rows.ProcState.ZOMBIE;
    const { context, identity } = view;
    const image = context?.image;
    return {
      pid: row.pid,
      ppid: row.ppid,
      pgid: row.pgid,
      sid: row.sid,
      state: row.state,
      zombie,
      uid: identity?.uid ?? 0,
      gid: identity?.gid ?? 0,
      image: BigInt(view.version),
      comm: identity?.comm ?? EMPTY_BYTES,
      cmdline: image?.cmdline ?? EMPTY_BYTES,
      ...(image?.exePath ? { exePath: image.exePath } : {}),
      // A borrowed view names its parent's program, never its parent's descriptors.
      fds:
        context && !zombie && !view.borrowed
          ? context.fds.listEntries().map((entry) => ({
              fd: entry.fd,
              label: utf8Encoder.encode(entry.ofd.label),
            }))
          : [],
    };
  }

  /**
   * What `row` shows. Its own context, live or kept past its exit; a row that names none shows no
   * image. A spawned child's context has no record until the page attaches its lane, after the
   * owner already published the row. Until then it shows its parent's, as a Linux child shows
   * its parent's image between `clone` and `execve`. The parent word is written once, at
   * publication, so it names the spawner. With the spawner gone too, the row is not shown yet.
   */
  private viewOf(rows: ProcRows, directory: SharedArrayBuffer, row: ProcRow): RowView | undefined {
    const own = this.contextOf(row.context);
    if (own)
      return { context: own, identity: identityOf(own), version: row.context, borrowed: false };
    // A context that already left still names its zombie; its descriptors are gone.
    const kept = this.left.get(row.context);
    if (kept || row.context === 0) {
      return { ...(kept ? { identity: kept } : {}), version: row.context, borrowed: false };
    }
    const parentRow = rows.captureProcRow(directory, row.ppid);
    const parent = parentRow ? this.contextOf(parentRow.context) : undefined;
    if (!parentRow || !parent) return undefined;
    return {
      context: parent,
      identity: identityOf(parent),
      version: parentRow.context,
      borrowed: true,
    };
  }

  private contextOf(context: number): FsContext | undefined {
    return context === 0 ? undefined : this.contexts.getProcess(context);
  }

  /**
   * Keep a leaving context's identity, and drop every kept one no row names any more. The kernel
   * does not see a reap, so a reaped zombie's entry goes here, at the next context exit, not at
   * the reap itself; the map holds at most the rows plus the context that just left.
   */
  private keepLeaving(proc: Readonly<FsContext>): void {
    const rows = this.rows;
    if (!rows) return;
    this.left.set(proc.context, identityOf(proc));
    const named = new Set(
      Array.from(this.directories.values()).flatMap((directory) => rows.procRowContexts(directory)),
    );
    for (const context of this.left.keys()) {
      if (!named.has(context)) this.left.delete(context);
    }
  }
}

function identityOf(proc: Readonly<FsContext>): ProcIdentity {
  return { comm: proc.image?.comm ?? EMPTY_BYTES, uid: proc.caller.uid, gid: proc.caller.gid };
}
