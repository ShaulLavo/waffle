import { MessageChannelConstructor } from "../../proc/intrinsics/host.js";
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
   * When the whole consent step must finish, as an epoch time, or undefined when the page is not
   * asked: it has no release handler, or the runtime is still starting. An app whose filesystem
   * is not ready has nothing to checkpoint, so its startup is cancelled instead.
   */
  releaseDeadline(): number | undefined;
  /**
   * Refuse every diskfs mount from now on, before it waits for any workspace lock, and settle the
   * ones attaching now, so `ownedDisks()` stops growing. Fails `"declined"` when they are still
   * attaching at `expiresAt`. Checkpoint I/O keeps running. `resume()` lifts the hold.
   */
  holdMounts(expiresAt: number | undefined): Promise<void>;
  /**
   * Ask the page for consent to release each of `workspaces`, one request per workspace, while
   * everything is still open; fails with a `"declined"` `TakeoverDeclinedError` when it keeps any
   * or `expiresAt` passes first, or with `ended`'s reason once `ended` aborts.
   */
  askRelease(workspaces: readonly string[], expiresAt: number, ended: AbortSignal): Promise<void>;
  /**
   * Fence every way in (page requests, guest lanes, RuntimeView ports), unwind what waits on
   * others (workspace locks, blocked guest calls) and settle what was admitted.
   */
  quiesce(): Promise<void>;
  /** A consent or a commit failed: reopen admission and mounts, and keep every workspace. */
  resume(): void;
  /** Close every disk, mounted or detached. Each closes even when one fails. */
  closeDisks(): Promise<unknown[]>;
  /**
   * Tell the page this runtime lost its workspaces; it stops the Worker on hearing it. Resolves
   * once the notification is posted.
   */
  reportLost(message: string): Promise<void>;
}

/** The one retirement every concurrent takeover request joins. */
interface Retirement {
  readonly receipts: Promise<Map<string, CommitReceipt>>;
  /** Every joined request has its reply on the channel and the page heard of any loss. */
  readonly settled: Promise<void>;
}

const workspacesOf = (disks: readonly MountedDiskHandle[]): string[] =>
  Array.from(new Set(Array.from(disks, (disk) => disk.workspace)));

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
  /** Aborts once disposal ends every consent still waiting on the page. */
  private readonly consentEnd = new AbortController();
  /** Rejects as `consentEnd` aborts. */
  private readonly consentEnded = Promise.withResolvers<never>();

  private constructor(
    private readonly kernel: RetiringKernel,
    private readonly channel: CoordinationChannel,
  ) {
    this.coordinator = new TakeoverCoordinator(channel);
    this.consentEnded.promise.catch(() => {});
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

  /** Resolves once the retirement under way, if any, has replied and reported any loss. */
  async settled(): Promise<void> {
    await this.retirement?.settled;
  }

  /**
   * Disposal began: join no later request, and decline a consent the page has not decided, so no
   * wait on the page's answer outlasts it. A retirement already committed to release goes on and
   * replies to its requests.
   */
  endConsent(): void {
    this.closing = true;
    const declined = new TakeoverDeclinedError("declined", "The runtime is being disposed");
    this.consentEnd.abort(declined);
    this.consentEnded.reject(declined);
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

  /**
   * Called as the request is acknowledged, so the disk it was acknowledged for is kept: one that
   * closes before the retirement commits still reports the final commit its release made.
   */
  private async release(workspace: string): Promise<CommitReceipt> {
    const acknowledged = this.kernel.ownedDisks().find((disk) => disk.workspace === workspace);
    this.retirement ??= this.retire(workspace);
    const receipt = (await this.retirement.receipts).get(workspace);
    if (receipt) return receipt;
    if (acknowledged) return lastCommitOf(acknowledged.driver);
    throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} is not open here`);
  }

  /**
   * The page consents first, for every workspace the retirement closes, while every disk is still
   * open. A declined retirement is forgotten, so a later request asks again. The page stops the
   * Worker on hearing of the loss, so every joined reply goes out first.
   */
  private retire(workspace: string): Retirement {
    const closed = this.consent().then(
      (owned) => this.commitAndClose(owned),
      (error: unknown) => {
        this.retirement = undefined;
        throw error;
      },
    );
    const answered = () => this.coordinator.answered();
    const settled = closed.then(async () => {
      await answered();
      await this.kernel.reportLost(`Workspace ${workspace} was taken over by another owner`);
    }, answered);
    const receipts = closed.then(({ receipts, failures }) => {
      if (failures.length > 0) throw new AggregateError(failures, "Closing workspaces failed");
      return receipts;
    });
    return { receipts, settled };
  }

  /**
   * Hold mounts first, settle the ones attaching, then ask once about that final set, all within
   * one deadline. Resolves to the disks the retirement commits: it keeps their handles, so one
   * unmounted while the page answers still reports its final commit.
   */
  private async consent(): Promise<readonly MountedDiskHandle[]> {
    const expiresAt = this.kernel.releaseDeadline();
    const ended = this.consentEnded.promise;
    try {
      await Promise.race([this.kernel.holdMounts(expiresAt), ended]);
      const owned = this.kernel.ownedDisks();
      if (expiresAt !== undefined) {
        await this.kernel.askRelease(workspacesOf(owned), expiresAt, this.consentEnd.signal);
      }
      return owned;
    } catch (error) {
      this.kernel.resume();
      throw error;
    }
  }

  /**
   * Commit every disk `owned` once the runtime is quiet, even one unmounted or closed by a detached
   * reference meanwhile, then close them all. Mounts are held, so no disk joins after consent. The loss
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

/**
 * Committed disks close, mounted ones (removed from `mounted` as each closes) and those a detached
 * reference still holds: each driver's release drains its admitted work and closes the disk, then
 * the transport closes. The loss is reported even when one fails to close: the runtime already
 * gave its workspaces up. Takeover and disposal share this order.
 */
export async function closeDisks(
  mounted: MountedDiskHandle[],
  retiring: ReadonlyMap<MountedDiskHandle, Promise<void>>,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  const fail = (error: unknown) => failures.push(error);
  // A failed release still closed its disk; closing the transport frees the workspace lock.
  for (const disk of mounted.slice().reverse()) {
    await disk.driver.release().catch(fail);
    await disk.closeDisk().catch(fail);
    const index = mounted.indexOf(disk);
    if (index !== -1) mounted.splice(index, 1);
  }
  for (const [disk, retired] of Array.from(retiring)) {
    await disk.driver.release().catch(fail);
    await retired.catch(fail);
  }
  return failures;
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
 * stays open for its checkpoint. `expiresAt` covers the whole round. The first answer other than
 * `"release"`, or none by the deadline, declines the round and asks no further workspace. `ended`
 * fails the round at once with its reason; the page, whose disposal ends it, stops its own handler.
 */
export async function askPageRelease(
  post: KernelEventSink | undefined,
  workspaces: readonly string[],
  expiresAt: number,
  ended?: AbortSignal,
): Promise<void> {
  for (const workspace of workspaces) await askReleaseOf(post, workspace, expiresAt, ended);
}

/** `pending` settled before `expiresAt`, or a `"declined"` takeover when it is still pending then. */
export async function settleBefore(
  pending: Promise<unknown>,
  expiresAt: number | undefined,
): Promise<void> {
  if (expiresAt === undefined) {
    await pending;
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new TakeoverDeclinedError("declined", "Mounts were still attaching")),
      Math.max(0, expiresAt - Date.now()),
    );
  });
  try {
    await Promise.race([pending, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One release request on its own reply port, closed once decided so a late answer is dropped. An
 * answer that arrives after `expiresAt` declines, even when the timer has yet to run, and one
 * after `ended` aborts reaches nobody.
 */
async function askReleaseOf(
  post: KernelEventSink | undefined,
  workspace: string,
  expiresAt: number,
  ended: AbortSignal | undefined,
): Promise<void> {
  ended?.throwIfAborted();
  const { port1: answers, port2: reply } = new MessageChannelConstructor();
  const answered = Promise.withResolvers<unknown>();
  answers.onmessage = (event: MessageEvent) =>
    answered.resolve(Date.now() < expiresAt ? event.data : "decline");
  const timer = setTimeout(() => answered.resolve("decline"), Math.max(0, expiresAt - Date.now()));
  const end = () => answered.reject(ended?.reason);
  ended?.addEventListener("abort", end, { once: true });
  post?.({ type: "release-request", workspace, expiresAt, reply }, [reply]);
  let answer: unknown;
  try {
    answer = await answered.promise;
  } finally {
    clearTimeout(timer);
    ended?.removeEventListener("abort", end);
    answers.close();
  }
  if (answer === "release") return;
  throw new TakeoverDeclinedError("declined", `The owner of ${workspace} declined to release it`);
}
