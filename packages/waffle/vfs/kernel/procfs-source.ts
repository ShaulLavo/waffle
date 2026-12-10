import type { ProcfsHooks, ProcfsProcessSnapshot } from "../procfs.js";
import type { CallerContext } from "../types.js";
import type { FsContext, FsContextTable } from "./process-table.js";
import { NO_TASK } from "./task-binding.js";

type ProcRows = typeof import("../../proc/directory/procfs-rows.js");
type ProcRow = import("../../proc/directory/procfs-rows.js").ProcRow;

const utf8Encoder = new TextEncoder();
/** `comm` is bytes cut at 15, so a multibyte name may end mid-character, as on Linux. */
const utf8Lenient = new TextDecoder();
const EMPTY_BYTES = new Uint8Array(0);

/**
 * `/proc`'s view: the process owner's rows say which processes exist, how they relate and what
 * state they are in; the filesystem context each row names supplies the image and descriptors.
 * Each root's process directory is mapped here read-only while the root lives.
 */
export class ProcfsSource implements ProcfsHooks {
  private readonly directories = new Map<number, SharedArrayBuffer>();
  /** Loaded with the first root, so a page that runs no process never loads it. */
  private rows: ProcRows | undefined;

  constructor(private readonly contexts: FsContextTable) {}

  /** Map `root`'s process directory, or drop it with `null`. */
  async setDirectory(root: number, directory: SharedArrayBuffer | null): Promise<void> {
    if (!directory) {
      this.directories.delete(root);
      return;
    }
    this.rows ??= await import("../../proc/directory/procfs-rows.js");
    this.directories.set(root, directory);
  }

  /** Drop every mapping, as the kernel Worker stops. */
  clear(): void {
    this.directories.clear();
  }

  listPids(): readonly number[] {
    const rows = this.rows;
    if (!rows) return [];
    return Array.from(this.directories.values()).flatMap((directory) =>
      rows.procRowPids(directory),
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
      const snapshot = this.render(rows, first);
      if (rows.procRowCurrent(directory, first)) return snapshot;
      // The row moved while it was read: render once more from a fresh capture. Only a row that
      // is gone answers nothing.
      const second = rows.captureProcRow(directory, pid);
      return second ? this.render(rows, second) : undefined;
    }
    return undefined;
  }

  /** One synchronous render from a row capture and the context it names. */
  private render(rows: ProcRows, row: ProcRow): ProcfsProcessSnapshot {
    const zombie = row.state === rows.ProcState.ZOMBIE;
    // A zombie keeps its name and credentials while its context does; its descriptors are gone.
    const context = this.contextOf(row.context);
    const image = context?.image;
    return {
      pid: row.pid,
      ppid: row.ppid,
      pgid: row.pgid,
      sid: row.sid,
      state: row.state,
      zombie,
      uid: context?.caller.uid ?? 0,
      gid: context?.caller.gid ?? 0,
      image: BigInt(row.context),
      comm: utf8Lenient.decode(image?.comm ?? EMPTY_BYTES),
      cmdline: image?.cmdline ?? EMPTY_BYTES,
      ...(image?.exePath ? { exePath: image.exePath } : {}),
      fds: context && !zombie
        ? context.fds.listEntries().map((entry) => ({
            fd: entry.fd,
            label: utf8Encoder.encode(entry.ofd.label),
          }))
        : [],
    };
  }

  private contextOf(context: number): FsContext | undefined {
    return context === 0 ? undefined : this.contexts.getProcess(context);
  }
}
