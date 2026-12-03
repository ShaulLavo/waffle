/**
 * When diskfs runs its tracing GC (§7.4). Every copy-on-write commit leaves superseded blocks
 * behind, so without collection a volume grows with every byte ever written.
 *
 * Pacing follows Go's GOGC: collect once the blocks in use have grown past the live set found
 * by the last collection by a fraction of that live set. A collection traces the live graph, so
 * tying its frequency to the live size keeps the amortized cost per written block constant.
 *
 * - Soft goal, growth >= max(1 MiB, live / 4): collect after a quiet period with no commits, so
 *   a burst of writes (an install, a save storm) never waits behind a collection. A quiet
 *   collection also gives whole empty extents back to the browser (three more commits).
 * - Hard goal, growth >= max(8 MiB, live): collect now, behind the current operation, with one
 *   commit that frees unreachable blocks for reuse. This bounds storage during sustained writes
 *   that never go quiet: live data, the commit the fallback root still pins, the hard goal, and
 *   the commit that crossed it.
 *
 * The live set of the last collection is persisted per extent (`ExtentStateRecord.liveBlocks`),
 * so a remount still sees garbage left by an earlier session and collects it once idle.
 */

const BLOCK_BYTES = 4096n;
const MIB_BLOCKS = (1024n * 1024n) / BLOCK_BYTES;
const SOFT_MIN_GROWTH_BLOCKS = MIB_BLOCKS;
const HARD_MIN_GROWTH_BLOCKS = 8n * MIB_BLOCKS;
const DEFAULT_IDLE_MS = 1_000;

export interface GcPacerHost {
  /** Blocks neither free nor reserved: live data plus garbage not yet collected. */
  readonly usedBlocks: () => bigint;
  /**
   * Running total of data blocks that deletes and truncations dropped from files. Overwrites
   * also count here and as growth, so the pacer takes the larger of the two, never the sum.
   */
  readonly droppedBlocks: () => bigint;
  /** Live blocks found by the last completed collection (persisted across remounts). */
  readonly liveBlocksAtLastGc: () => bigint;
  /**
   * Run one collection on the volume's commit chain. `busy` collections only free blocks for
   * reuse; `quiet` ones also delete empty extents.
   */
  readonly collect: (mode: "busy" | "quiet") => Promise<unknown>;
}

export interface GcPacerOptions {
  /** Quiet period after the last commit before a soft-goal collection. */
  readonly idleMs?: number;
}

export function gcGrowthGoals(liveBlocks: bigint): {
  readonly soft: bigint;
  readonly hard: bigint;
} {
  const quarter = liveBlocks / 4n;
  return {
    soft: quarter > SOFT_MIN_GROWTH_BLOCKS ? quarter : SOFT_MIN_GROWTH_BLOCKS,
    hard: liveBlocks > HARD_MIN_GROWTH_BLOCKS ? liveBlocks : HARD_MIN_GROWTH_BLOCKS,
  };
}

export class GcPacer {
  private readonly host: GcPacerHost;
  private readonly idleMs: number;
  private running = false;
  private collecting = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** In-use blocks right after the last collection; growth is measured from here. */
  private baseline = 0n;
  private droppedBaseline = 0n;
  private liveBlocks = 0n;

  constructor(host: GcPacerHost, options: GcPacerOptions = {}) {
    this.host = host;
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  }

  /** Begin pacing a mounted writable volume. Garbage left by earlier sessions counts as growth. */
  start(): void {
    this.running = true;
    this.liveBlocks = this.host.liveBlocksAtLastGc();
    this.baseline = this.liveBlocks;
    this.droppedBaseline = this.host.droppedBlocks();
    this.evaluate(false);
  }

  /** Stop pacing (volume release). An in-flight collection finishes on the commit chain. */
  stop(): void {
    this.running = false;
    this.clearIdleTimer();
  }

  /** A root was published. Cheap: one subtraction and two comparisons. */
  noteCommit(): void {
    if (!this.running || this.collecting) return;
    this.evaluate(true);
  }

  private evaluate(allowImmediate: boolean): void {
    const used = this.host.usedBlocks();
    const growth = used > this.baseline ? used - this.baseline : 0n;
    const dropped = this.host.droppedBlocks() - this.droppedBaseline;
    const goals = gcGrowthGoals(this.liveBlocks);
    // Deleting files makes garbage without growing the volume; let it start a quiet collection.
    if ((growth > dropped ? growth : dropped) < goals.soft) return;
    if (allowImmediate && growth >= goals.hard) {
      this.runCollection("busy");
      return;
    }
    this.armIdleTimer();
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    const timer = setTimeout(() => {
      this.idleTimer = undefined;
      this.runCollection("quiet");
    }, this.idleMs);
    // Never keep a host process alive just to collect garbage.
    (timer as { unref?: () => void }).unref?.();
    this.idleTimer = timer;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === undefined) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private runCollection(mode: "busy" | "quiet"): void {
    if (!this.running || this.collecting) return;
    this.clearIdleTimer();
    this.collecting = true;
    // A failed collection (fault, release, damaged fallback root) leaves the volume as it was;
    // the next growth goal retries it. The volume's own fault state reports real I/O failures.
    void this.host
      .collect(mode)
      .catch(() => undefined)
      .finally(() => {
        this.collecting = false;
        this.liveBlocks = this.host.liveBlocksAtLastGc();
        this.baseline = this.host.usedBlocks();
        this.droppedBaseline = this.host.droppedBlocks();
      });
  }
}
