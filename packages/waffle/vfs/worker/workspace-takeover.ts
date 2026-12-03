import type { DiskfsDriver } from "../diskfs/engine.js";
import { Errno, VfsErrnoError } from "../errno.js";
import {
  TakeoverCoordinator,
  TakeoverDeclinedError,
  WORKSPACE_TAKEOVER_CHANNEL,
  broadcastCoordination,
  type CoordinationChannel,
} from "../ownership/takeover.js";
import type { CommitReceipt } from "../types.js";
import type { KernelEventSink } from "./protocol.js";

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
   * Ask the page for consent to release each of `workspaces`, one request per workspace, while
   * everything is still open; fails with a `"declined"` `TakeoverDeclinedError` when it keeps any.
   * False when the page has no release handler, or while the runtime is still starting: an app
   * whose filesystem is not ready yet has nothing to checkpoint, so startup is cancelled instead.
   */
  askRelease(workspaces: readonly string[]): Promise<boolean>;
  /**
   * Refuse every diskfs mount that has not attached yet, and settle the ones attaching now, so
   * `ownedDisks()` stops growing. Checkpoint I/O keeps running. `resume()` lifts the hold.
   */
  holdMounts(): Promise<void>;
  /**
   * Fence every way in (page requests, guest lanes, RuntimeView ports), unwind what waits on
   * others (workspace locks, blocked guest calls) and settle what was admitted.
   */
  quiesce(): Promise<void>;
  /** A consent or a commit failed: reopen admission and mounts, and keep every workspace. */
  resume(): void;
  /** Close every disk, mounted or detached. Each closes even when one fails. */
  closeDisks(): Promise<unknown[]>;
  /** Tell the page this runtime lost its workspaces; it stops the Worker on hearing it. */
  reportLost(message: string): void;
}

/** The one retirement every concurrent takeover request joins. */
interface Retirement {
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
   * A closing or retired kernel owns nothing and stays silent to later requests. Otherwise, live
   * `ownedDisks()` tracks every mounted and detached-but-closing workspace whose lock this kernel
   * still holds, so a late mount joins at once and any disk that finishes closing drops out at once.
   */
  private owns(workspace: string): boolean {
    if (this.closing) return false;
    return this.kernel.ownedDisks().some((disk) => disk.workspace === workspace);
  }

  private async release(workspace: string): Promise<CommitReceipt> {
    this.retirement ??= this.retire(workspace);
    const receipt = (await this.retirement.receipts).get(workspace);
    if (!receipt) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} is not open here`);
    return receipt;
  }

  /**
   * The page consents first, for every workspace the retirement closes, while every disk is still
   * open. A declined retirement is forgotten, so a later request asks again. The page stops the
   * Worker on hearing of the loss, so every joined reply goes out first.
   */
  private retire(workspace: string): Retirement {
    const closed = this.consent().then(
      () => this.commitAndClose(this.kernel.ownedDisks()),
      (error: unknown) => {
        this.retirement = undefined;
        throw error;
      },
    );
    const answered = () => this.coordinator.answered();
    const settled = closed.then(async () => {
      await answered();
      this.kernel.reportLost(`Workspace ${workspace} was taken over by another owner`);
    }, answered);
    const receipts = closed.then(({ receipts, failures }) => {
      if (failures.length > 0) throw new AggregateError(failures, "Closing workspaces failed");
      return receipts;
    });
    return { receipts, settled };
  }

  /**
   * Ask about every owned workspace, then hold new mounts and ask about any that attached while
   * the page answered, so the set the retirement closes is final before anything is revoked.
   */
  private async consent(): Promise<void> {
    const asked = new Set<string>();
    const consenting = await this.askUnasked(asked);
    await this.kernel.holdMounts();
    try {
      if (consenting) await this.askUnasked(asked);
    } catch (error) {
      this.kernel.resume();
      throw error;
    }
  }

  /**
   * Ask about each owned workspace not in `asked` until none is left. False when the kernel asks
   * nothing, so the retirement needs no consent.
   */
  private async askUnasked(asked: Set<string>): Promise<boolean> {
    for (;;) {
      const unasked = this.ownedWorkspaces().filter((workspace) => !asked.has(workspace));
      if (unasked.length === 0) return true;
      for (const workspace of unasked) asked.add(workspace);
      if (!(await this.kernel.askRelease(unasked))) return false;
    }
  }

  private ownedWorkspaces(): string[] {
    return Array.from(new Set(Array.from(this.kernel.ownedDisks(), (disk) => disk.workspace)));
  }

  /**
   * Commit every disk `owned` once the runtime is quiet, even one a detached reference closed
   * meanwhile, then close them all. Mounts are held, so no disk joins after consent. The loss
   * stands even when one fails to close: the runtime already gave its workspaces up.
   */
  private async commitAndClose(
    owned: readonly MountedDiskHandle[],
  ): Promise<{ readonly receipts: Map<string, CommitReceipt>; readonly failures: unknown[] }> {
    this.takenOver = true;
    const receipts = new Map<string, CommitReceipt>();
    try {
      await this.kernel.quiesce();
      for (const disk of owned) {
        receipts.set(disk.workspace, await lastCommitOf(disk.driver));
      }
    } catch (error) {
      this.takenOver = false;
      this.retirement = undefined;
      this.kernel.resume();
      throw error;
    }
    const failures = await this.kernel.closeDisks();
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

/**
 * Ask the page, one workspace at a time, whether each of `workspaces` may go, while every disk
 * stays open for its checkpoint. One deadline, `timeoutMs` from now, covers the whole round. A page
 * without a release handler (no `timeoutMs`) is not asked, and the result is false. The first
 * answer other than `"release"`, or none by the deadline, declines the round and asks no further
 * workspace.
 */
export async function askPageRelease(
  post: KernelEventSink | undefined,
  workspaces: readonly string[],
  timeoutMs: number | undefined,
): Promise<boolean> {
  if (timeoutMs === undefined) return false;
  const expiresAt = Date.now() + timeoutMs;
  for (const workspace of workspaces) await askReleaseOf(post, workspace, expiresAt);
  return true;
}

/**
 * One release request on its own reply port, closed once decided so a late answer is dropped. An
 * answer that arrives after `expiresAt` declines, even when the timer has yet to run.
 */
function askReleaseOf(
  post: KernelEventSink | undefined,
  workspace: string,
  expiresAt: number,
): Promise<void> {
  const { port1: answers, port2: reply } = new MessageChannel();
  const answered = Promise.withResolvers<unknown>();
  answers.onmessage = (event: MessageEvent) =>
    answered.resolve(Date.now() < expiresAt ? event.data : "decline");
  const timer = setTimeout(() => answered.resolve("decline"), Math.max(0, expiresAt - Date.now()));
  post?.({ type: "release-request", workspace, expiresAt, reply }, [reply]);
  return answered.promise.then((answer) => {
    clearTimeout(timer);
    answers.close();
    if (answer === "release") return;
    throw new TakeoverDeclinedError("declined", `The owner of ${workspace} declined to release it`);
  });
}
