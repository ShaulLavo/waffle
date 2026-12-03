import type { DiskfsDriver } from "../diskfs/engine.js";
import { Errno, VfsErrnoError } from "../errno.js";
import {
  TakeoverCoordinator,
  WORKSPACE_TAKEOVER_CHANNEL,
  broadcastCoordination,
  type CoordinationChannel,
} from "../ownership/takeover.js";
import type { CommitReceipt } from "../types.js";

/** A workspace disk under its exclusive lock, and how to close it and its I/O transport. */
export interface MountedDiskHandle {
  readonly workspace: string;
  readonly driver: DiskfsDriver;
  readonly closeDisk: () => Promise<void>;
}

/** The kernel's own steps, in the order a takeover retirement runs them. */
export interface RetiringKernel {
  /** Mounted and detached-but-open disks: both hold their workspace lock. */
  ownedDisks(): readonly MountedDiskHandle[];
  /**
   * Fence every way in (page requests, guest lanes, RuntimeView ports), unwind what waits on
   * others (workspace locks, blocked guest calls) and settle what was admitted.
   */
  quiesce(): Promise<void>;
  /** A commit failed: reopen admission and keep every workspace. */
  resume(): void;
  /**
   * Close every disk, mounted or detached. Each closes even when one fails, and reports its
   * workspace once its lock is freed so the retiring kernel stops answering for it.
   */
  closeDisks(onReleased: (workspace: string) => void): Promise<unknown[]>;
  /** Tell the page this runtime lost its workspaces; it stops the Worker on hearing it. */
  reportLost(message: string): void;
}

/** The one retirement every concurrent takeover request joins. */
interface Retirement {
  readonly workspaces: Set<string>;
  readonly receipts: Promise<Map<string, CommitReceipt>>;
  /** Every joined request has its reply on the channel and the page heard of any loss. */
  readonly settled: Promise<void>;
}

/**
 * Answers `workspaces.requestTakeover` for every workspace a kernel holds. Losing one workspace
 * retires the whole runtime, so concurrent requests join one retirement and each gets its own
 * workspace's last commit. A failed retirement is forgotten, so a later request tries again.
 */
export class WorkspaceTakeover {
  /** Another owner took a workspace over: the kernel refuses every later request. */
  takenOver = false;
  private retirement: Retirement | undefined;
  private closing = false;
  private readonly coordinator: TakeoverCoordinator;

  private constructor(
    private readonly kernel: RetiringKernel,
    private readonly channel: CoordinationChannel,
  ) {
    this.coordinator = new TakeoverCoordinator(channel);
    this.coordinator.registerOwner({
      ownerId: crypto.randomUUID(),
      ownsVolume: (workspace) => this.owns(workspace),
      drainAndRelease: (workspace) => this.release(workspace),
    });
  }

  /** Undefined where the platform has no `BroadcastChannel`. */
  static serve(kernel: RetiringKernel): WorkspaceTakeover | undefined {
    const channel = broadcastCoordination(WORKSPACE_TAKEOVER_CHANNEL);
    return channel ? new WorkspaceTakeover(kernel, channel) : undefined;
  }

  /**
   * Join no later request, let the retirement under way answer the requests it already joined,
   * then stop answering. Fences synchronously: a request arriving after the call is never joined.
   */
  async close(): Promise<void> {
    this.closing = true;
    await this.retirement?.settled;
    await this.coordinator.answered();
    this.coordinator.close();
    this.channel.close();
  }

  /**
   * A closing or retired kernel owns nothing and stays silent to later requests. A retiring one
   * answers for every workspace it still holds or is committing (including a late mount admitted
   * before quiescing finished), and stops answering for each workspace as soon as its disk closes.
   */
  private owns(workspace: string): boolean {
    if (this.closing) return false;
    if (this.retirement?.workspaces.has(workspace)) return true;
    return this.kernel.ownedDisks().some((disk) => disk.workspace === workspace);
  }

  private async release(workspace: string): Promise<CommitReceipt> {
    this.retirement ??= this.retire(workspace);
    const receipt = (await this.retirement.receipts).get(workspace);
    if (!receipt) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} is not open here`);
    return receipt;
  }

  /** The page stops the Worker on hearing of the loss, so every joined reply goes out first. */
  private retire(workspace: string): Retirement {
    const owned = this.kernel.ownedDisks();
    const workspaces = new Set(owned.map((disk) => disk.workspace));
    const closed = this.commitAndClose(owned, workspaces);
    const answered = () => this.coordinator.answered();
    const settled = closed.then(async () => {
      await answered();
      this.kernel.reportLost(`Workspace ${workspace} was taken over by another owner`);
    }, answered);
    const receipts = closed.then(({ receipts, failures }) => {
      if (failures.length > 0) throw new AggregateError(failures, "Closing workspaces failed");
      return receipts;
    });
    return { workspaces, receipts, settled };
  }

  /**
   * Commit every disk `owned` when the retirement began, even one a detached reference closed
   * meanwhile, and every disk a mount admitted before the retirement finished while it drained.
   * Only then close them all. The loss stands even when one fails to close: the runtime already
   * gave its workspaces up.
   */
  private async commitAndClose(
    owned: readonly MountedDiskHandle[],
    retiring: Set<string>,
  ): Promise<{ readonly receipts: Map<string, CommitReceipt>; readonly failures: unknown[] }> {
    this.takenOver = true;
    const receipts = new Map<string, CommitReceipt>();
    try {
      await this.kernel.quiesce();
      const mountedMeanwhile = this.kernel.ownedDisks().filter((disk) => !owned.includes(disk));
      for (const disk of mountedMeanwhile) retiring.add(disk.workspace);
      for (const disk of owned.concat(mountedMeanwhile)) {
        receipts.set(disk.workspace, await lastCommitOf(disk.driver));
      }
    } catch (error) {
      this.takenOver = false;
      this.retirement = undefined;
      this.kernel.resume();
      throw error;
    }
    const failures = await this.kernel.closeDisks((workspace) => retiring.delete(workspace));
    retiring.clear();
    return { receipts, failures };
  }
}

/** A detached volume may already be released: its release committed what a successor finds. */
function lastCommitOf(driver: DiskfsDriver): Promise<CommitReceipt> {
  if (!driver.isReleased) return driver.sync(0n);
  const receipt = driver.releaseReceipt;
  if (receipt) return Promise.resolve(receipt);
  return Promise.reject(new VfsErrnoError(Errno.EIO, "The volume's final commit failed"));
}
