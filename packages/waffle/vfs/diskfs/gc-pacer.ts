/**
 * When diskfs runs its tracing GC (§7.4). Every copy-on-write commit leaves superseded blocks
 * behind, so without collection a volume grows with every byte ever written.
 *
 * Pacing follows Go's GOGC: collect once the blocks in use have grown past the live set found
 * by the last collection by a fraction of that live set. A collection traces the live graph, so
 * tying its frequency to the live size keeps the amortized cost per written block constant.
 *
 * - Quiet goal, growth (or blocks that deletes and truncations dropped) >= max(1 MiB, live / 4):
 *   collect after a quiet period with no commits, so a burst of writes (an install, a save
 *   storm) never waits behind a collection.
 * - Busy goal, growth >= min(max(8 MiB, live), half the remaining capacity): collect right after
 *   the commit that crossed it. This bounds storage during sustained writes that never go quiet:
 *   live data, the goal, and the commit that crossed it. A busy collection leaves empty extents
 *   in place, so it owes a quiet collection once commits stop.
 *
 * The pacer only decides. The volume runs a due collection on its commit chain when the working
 * epoch is clean, so a collection never commits (or rolls back) anyone's unsynced writes.
 *
 * The live set of the last collection is persisted per extent (`ExtentStateRecord.liveBlocks`),
 * so a remount still sees garbage left by an earlier session and collects it once quiet.
 */

const BLOCK_BYTES = 4096n;
const MIB_BLOCKS = (1024n * 1024n) / BLOCK_BYTES;
const QUIET_MIN_GROWTH_BLOCKS = MIB_BLOCKS;
const BUSY_MIN_GROWTH_BLOCKS = 8n * MIB_BLOCKS;
/** Floor for the capacity-limited busy goal, so a nearly full volume does not collect per commit. */
const BUSY_FLOOR_BLOCKS = 64n;
const DEFAULT_IDLE_MS = 1_000;

export type GcMode = "busy" | "quiet";

export interface GcPacerHost {
  /** Blocks neither free nor reserved: live data plus garbage not yet collected. */
  readonly usedBlocks: () => bigint;
  /** The volume's allocation ceiling in blocks. */
  readonly capacityBlocks: () => bigint;
  /**
   * Running total of data blocks that deletes and truncations dropped from files. Overwrites
   * also count here and as growth, so the pacer takes the larger of the two, never the sum.
   */
  readonly droppedBlocks: () => bigint;
  /** Live blocks found by the last completed collection (persisted across remounts). */
  readonly liveBlocksAtLastGc: () => bigint;
  /**
   * Whether a persisted extent may hold no live blocks: a busy collection before the last
   * unmount left it for a quiet one. Extents written since the last collection also qualify;
   * the only cost is one quiet collection after the mount goes idle.
   */
  readonly hasEmptyExtents: () => boolean;
  /** A quiet collection came due with no commit chain turn to run it: start an empty turn. */
  readonly wake: () => void;
}

export interface GcPacerOptions {
  /** Quiet period after the last commit before a quiet collection. */
  readonly idleMs?: number;
}

export function gcGrowthGoals(
  liveBlocks: bigint,
  headroomBlocks: bigint,
): { readonly quiet: bigint; readonly busy: bigint } {
  const quarter = liveBlocks / 4n;
  const quiet = quarter > QUIET_MIN_GROWTH_BLOCKS ? quarter : QUIET_MIN_GROWTH_BLOCKS;
  const goal = liveBlocks > BUSY_MIN_GROWTH_BLOCKS ? liveBlocks : BUSY_MIN_GROWTH_BLOCKS;
  const halfHeadroom = headroomBlocks > 0n ? headroomBlocks / 2n : 0n;
  const limited = goal < halfHeadroom ? goal : halfHeadroom;
  return { quiet, busy: limited > BUSY_FLOOR_BLOCKS ? limited : BUSY_FLOOR_BLOCKS };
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
  /** A quiet collection is owed whatever the growth: a busy one left empty extents, or one was deferred. */
  private quietOwed = false;
  /** A collection the volume should run at its next clean commit chain turn. */
  due: GcMode | undefined;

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
    this.quietOwed = this.host.hasEmptyExtents();
    this.evaluate(false);
  }

  /** Stop pacing (volume release). A collection already running finishes on the commit chain. */
  stop(): void {
    this.running = false;
    this.due = undefined;
    this.clearIdleTimer();
  }

  /** A root was published. Cheap: a few subtractions and comparisons. */
  noteCommit(): void {
    if (!this.running || this.collecting) return;
    this.evaluate(true);
  }

  /** The working epoch was dirty when a quiet collection came due; the next commit re-arms it. */
  deferQuiet(): void {
    if (this.due !== "quiet") return;
    this.due = undefined;
    this.quietOwed = true;
  }

  collectionStarted(): void {
    this.collecting = true;
    this.due = undefined;
    this.clearIdleTimer();
  }

  /** Measure the next growth from here, whether the collection succeeded or not. */
  collectionFinished(mode: GcMode): void {
    this.collecting = false;
    this.liveBlocks = this.host.liveBlocksAtLastGc();
    this.baseline = this.host.usedBlocks();
    this.droppedBaseline = this.host.droppedBlocks();
    this.quietOwed = mode === "busy";
    if (this.running && this.quietOwed) this.armIdleTimer();
  }

  private evaluate(allowBusy: boolean): void {
    const used = this.host.usedBlocks();
    const growth = used > this.baseline ? used - this.baseline : 0n;
    const dropped = this.host.droppedBlocks() - this.droppedBaseline;
    const capacity = this.host.capacityBlocks();
    const headroom = capacity > this.baseline ? capacity - this.baseline : 0n;
    const goals = gcGrowthGoals(this.liveBlocks, headroom);
    if (allowBusy && growth >= goals.busy) {
      this.clearIdleTimer();
      this.due = "busy";
      return;
    }
    // Deleting files makes garbage without growing the volume; let it start a quiet collection.
    if (this.quietOwed || (growth > dropped ? growth : dropped) >= goals.quiet) this.armIdleTimer();
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    const timer = setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.running || this.collecting || this.due) return;
      this.due = "quiet";
      this.host.wake();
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
}

/**
 * Reads that hold tree roots across awaits outside the commit chain. A collection first waits
 * for the reads already in flight: later reads start from the roots it traces (§7.4 step 5).
 * Two buckets, so a steady stream of new reads never starves the drain.
 */
export class ReadEpochs {
  private epoch = 0;
  private readonly active = [0, 0];
  private drained: (() => void) | undefined;
  private held: Promise<void> | undefined;
  private admit: (() => void) | undefined;

  enter(): number {
    const bucket = this.epoch & 1;
    this.active[bucket]!++;
    return bucket;
  }

  /** True while any read is in flight, whichever epoch it entered. */
  get busy(): boolean {
    return this.active[0]! + this.active[1]! > 0;
  }

  exit(bucket: number): void {
    this.active[bucket]!--;
    if (this.active[bucket] !== 0 || bucket === (this.epoch & 1)) return;
    const resolve = this.drained;
    this.drained = undefined;
    resolve?.();
  }

  /**
   * Hold reads that enter from now on until `admitReads`. A writer that rewrites a page in place
   * holds them until it publishes or rolls back its roots, so no read captures a root that still
   * names the page's previous incarnation.
   */
  holdNewReads(): void {
    this.held ??= new Promise((resolve) => {
      this.admit = resolve;
    });
  }

  admitReads(): void {
    const admit = this.admit;
    this.held = undefined;
    this.admit = undefined;
    admit?.();
  }

  /**
   * Run one read inside the current epoch. It counts as busy before it waits on a hold, so the
   * writer rewrites no further page in place once the read is queued.
   */
  async run<T>(read: () => Promise<T>): Promise<T> {
    const bucket = this.enter();
    try {
      if (this.held) await this.held;
      return await read();
    } finally {
      this.exit(bucket);
    }
  }

  /** Resolves once every read that entered before this call has exited. Callers serialize. */
  drain(): Promise<void> {
    const previous = this.epoch & 1;
    this.epoch++;
    if (this.active[previous] === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.drained = resolve;
    });
  }
}
