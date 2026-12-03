import { Errno, VfsErrnoError } from "../errno.js";
import { EXTENT_STATE_ACTIVE, type DiskInode, type ExtentStateRecord } from "./codec.js";
import { GcPacer, type GcPacerOptions } from "./gc-pacer.js";

/** What the schedule needs from a writable diskfs volume. */
export interface DiskfsGcScheduleHost {
  readonly maxBlocks: bigint;
  usedBlocks(): bigint;
  listExtents(): readonly ExtentStateRecord[];
  /** Writes or stage appends a failed commit would roll back (rollback closes dirty stages). */
  hasUncommittedWork(): boolean;
  /** Open and not faulted, after syncing the disk's fault latch. */
  isHealthy(): boolean;
  /** Release has begun: no new collection may start ahead of its final sync. */
  isClosing(): boolean;
  barrierInFlight(): boolean;
  /**
   * On the commit chain: settle the barrier, drain in-flight reads, rotate the fallback slot so
   * it stops pinning the latest commit's garbage, then trace and collect.
   */
  collect(reclaimEmptyExtents: boolean): Promise<void>;
  /** Start an empty commit chain turn; its tail runs `collectIfDue()`. */
  wake(): void;
}

/**
 * Runs the collections the pacer asks for (`gc-pacer.ts`) on a volume's commit chain. A
 * collection starts only at the tail of a chain turn, when nothing is uncommitted and no root
 * barrier is in flight: its commits then carry no one's unsynced work, and it never holds the
 * chain waiting on a barrier while storage flushes.
 */
export class DiskfsGcSchedule {
  private readonly host: DiskfsGcScheduleHost;
  private readonly pacer: GcPacer;
  /** Data blocks deletes and truncations dropped from cached inodes: a pacing hint only. */
  private droppedBlocks = 0n;

  constructor(host: DiskfsGcScheduleHost, options: GcPacerOptions | undefined) {
    this.host = host;
    this.pacer = new GcPacer(
      {
        usedBlocks: () => host.usedBlocks(),
        capacityBlocks: () => host.maxBlocks,
        liveBlocksAtLastGc: () => this.liveBlocksAtLastGc(),
        hasEmptyExtents: () => this.hasEmptyExtents(),
        droppedBlocks: () => this.droppedBlocks,
        wake: () => host.wake(),
      },
      options,
    );
  }

  start(): void {
    this.pacer.start();
  }

  stop(): void {
    this.pacer.stop();
  }

  /** Count blocks a file lost (`blocks` is in 512-byte units). Uncached inodes go uncounted. */
  noteDroppedBlocks(previous: DiskInode | undefined, nextBlocks: bigint): void {
    if (!previous || previous.blocks <= nextBlocks) return;
    this.droppedBlocks += (previous.blocks - nextBlocks) / 8n;
  }

  /**
   * Off the chain, when a root lands: bookkeeping only. A collection that came due (or stayed
   * due behind the barrier) gets a chain turn.
   */
  noteLandedCommit(): void {
    this.pacer.noteCommit();
    if (this.pacer.due) this.host.wake();
  }

  /** At the tail of every commit chain turn. A busy collection stays due; a quiet one is owed. */
  async collectIfDue(): Promise<void> {
    const mode = this.pacer.due;
    if (!mode) return;
    if (this.host.hasUncommittedWork()) {
      this.pacer.deferQuiet();
      return;
    }
    if (!this.host.isHealthy() || this.host.isClosing() || this.host.barrierInFlight()) return;
    this.pacer.collectionStarted();
    try {
      await this.host.collect(mode === "quiet");
    } catch {
      // A failed collection leaves the committed state as it was; the next goal retries.
    } finally {
      this.pacer.collectionFinished(mode);
    }
  }

  /**
   * In a mutation's chain turn, after it rolled back: answer an `ENOSPC` with one collection and
   * report whether to retry. Only when nothing else is uncommitted, so the collection's commits
   * never carry (or, failing, discard) anyone's unsynced work; otherwise the writer gets the
   * `ENOSPC`, and a `sync()` before retrying lets the next attempt collect. A barrier in flight
   * is awaited on the chain first (rare path: the frozen prefix's blocks become reclaimable only
   * once it lands).
   */
  async collectBeforeRetry(error: unknown): Promise<boolean> {
    if (!(error instanceof VfsErrnoError) || error.errno !== Errno.ENOSPC) return false;
    if (!this.host.isHealthy() || this.host.hasUncommittedWork()) return false;
    this.pacer.collectionStarted();
    try {
      await this.host.collect(true);
    } finally {
      this.pacer.collectionFinished("quiet");
    }
    return true;
  }

  /** Live blocks the last collection found, as persisted per extent. */
  private liveBlocksAtLastGc(): bigint {
    let live = 0n;
    for (const ext of this.host.listExtents()) live += BigInt(ext.liveBlocks);
    return live;
  }

  private hasEmptyExtents(): boolean {
    return this.host
      .listExtents()
      .some(
        (ext) =>
          ext.extentId !== 0 &&
          ext.state === EXTENT_STATE_ACTIVE &&
          ext.liveBlocks === 0 &&
          ext.allocatedBlocks > 0,
      );
  }
}
