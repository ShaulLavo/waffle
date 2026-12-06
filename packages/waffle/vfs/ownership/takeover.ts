import { BroadcastChannelConstructor } from "../../proc/intrinsics/channels.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { WorkspaceReleaseHandler, WorkspaceReleaseOptions } from "../public/types.js";
import type { CommitReceipt, VolumeId } from "../types.js";

export const DEFAULT_TAKEOVER_GRACE_MS = 1_500;
/** How long an owner's release handler may run before its silence declines the takeover. */
const DEFAULT_RELEASE_TIMEOUT_MS = 1_000;

/** Why an owner kept its workspace: its final commit failed, or it declined to let go. */
export type Refusal = "flush-failed" | "declined";

export class TakeoverDeclinedError extends VfsErrnoError {
  readonly reason: Refusal | "unresponsive";
  constructor(reason: Refusal | "unresponsive", message: string) {
    super(Errno.EBUSY, message);
    this.reason = reason;
  }
}

/** The longest delay a timer honors: browsers, Bun and Node fire a longer one at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * A millisecond option, `fallback` only when left out. Anything but a number from 0 to
 * `MAX_TIMEOUT_MS`, `null` included, fails EINVAL rather than meaning a different wait.
 */
export function timeoutOption(name: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value === "number" && value >= 0 && value <= MAX_TIMEOUT_MS) return value;
  throw new VfsErrnoError(
    Errno.EINVAL,
    `${name} must be a number of milliseconds from 0 to ${MAX_TIMEOUT_MS}`,
  );
}

/** `options.releaseTimeoutMs`, defaulted and checked as `timeoutOption` does. */
export function releaseTimeout(options: WorkspaceReleaseOptions | undefined): number {
  return timeoutOption("releaseTimeoutMs", options?.releaseTimeoutMs, DEFAULT_RELEASE_TIMEOUT_MS);
}

/** The answer a release handler gave, or `"decline"` when it threw or ran out of time. */
async function answerOf(
  handler: WorkspaceReleaseHandler,
  workspace: VolumeId,
  signal: AbortSignal,
): Promise<"release" | "decline"> {
  const timedOut = new Promise<"decline">((resolve) =>
    signal.addEventListener("abort", () => resolve("decline"), { once: true }),
  );
  const answered = Promise.resolve()
    .then(() => handler({ workspace, signal }))
    .catch(() => "decline" as const);
  return Promise.race([answered, timedOut]);
}

/**
 * Ask `handler` whether `workspace` may go, within `timeoutMs`. Resolves once it answers
 * `"release"` before the deadline; any other outcome fails with a `"declined"`
 * `TakeoverDeclinedError`. The handler's signal aborts at the deadline, when `ended` aborts (the
 * asker stopped waiting), or when a late answer arrives before the timer could run.
 */
export async function consentToRelease(
  handler: WorkspaceReleaseHandler,
  workspace: VolumeId,
  timeoutMs: number,
  ended?: AbortSignal,
): Promise<void> {
  const declined = () =>
    new TakeoverDeclinedError("declined", `The owner of ${workspace} declined to release it`);
  if (ended?.aborted) throw declined();
  const expiresAt = Date.now() + timeoutMs;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const end = () => deadline.abort();
  ended?.addEventListener("abort", end, { once: true });
  let answer: "release" | "decline";
  try {
    answer = await answerOf(handler, workspace, deadline.signal);
  } finally {
    clearTimeout(timer);
    ended?.removeEventListener("abort", end);
  }
  if (answer === "release" && !deadline.signal.aborted && Date.now() < expiresAt) return;
  if (Date.now() >= expiresAt) deadline.abort();
  throw declined();
}

export type CoordinationMessage =
  | {
      readonly kind: "takeover-request";
      readonly requestId: string;
      readonly volumeId: VolumeId;
      readonly requesterId: string;
    }
  | {
      readonly kind: "takeover-ack";
      readonly requestId: string;
      readonly volumeId: VolumeId;
      readonly ownerId: string;
    }
  | {
      readonly kind: "takeover-released";
      readonly requestId: string;
      readonly volumeId: VolumeId;
      readonly ownerId: string;
      readonly receipt: WireCommitReceipt;
    }
  | {
      readonly kind: "takeover-busy";
      readonly requestId: string;
      readonly volumeId: VolumeId;
      readonly ownerId: string;
      readonly refusal: Refusal;
      readonly reason: string;
    };

/** A `CommitReceipt` as it crosses the channel: bigints travel as decimal strings. */
/** @public A package entry exports it because public signatures name it. */
export interface WireCommitReceipt {
  readonly volume: VolumeId;
  readonly commit: string;
  readonly throughMutation: string;
}

/**
 * BroadcastChannel-like coordination transport (Spec §9: carries coordination/status ONLY,
 * never storage authority). Injected by the workspace owner; tests use an in-memory bus.
 */
export interface CoordinationChannel {
  postMessage(msg: CoordinationMessage): void;
  subscribe(listener: (msg: CoordinationMessage) => void): () => void;
  close(): void;
}

/** BroadcastChannel carrying workspace takeover requests between every owner on the origin. */
export const WORKSPACE_TAKEOVER_CHANNEL = "waffle-workspaces-v1";

/** A `CoordinationChannel` over `BroadcastChannel`; undefined where the platform has none. */
export function broadcastCoordination(name: string): CoordinationChannel | undefined {
  if (typeof BroadcastChannelConstructor === "undefined") return undefined;
  const channel = new BroadcastChannelConstructor(name);
  return {
    postMessage: (message) => channel.postMessage(message),
    subscribe(listener) {
      const onMessage = (event: MessageEvent): void => listener(event.data);
      channel.addEventListener("message", onMessage);
      return () => channel.removeEventListener("message", onMessage);
    },
    close: () => channel.close(),
  };
}

export interface OwnerTakeoverResponder {
  readonly ownerId: string;
  ownsVolume(volumeId: VolumeId): boolean;
  /**
   * Perform full cooperative drain: stop admissions -> settle -> commit durable prefix ->
   * detach mounts -> close extents -> release meta last. Returns the last commit receipt ONLY
   * AFTER release.
   */
  drainAndRelease(volumeId: VolumeId): Promise<CommitReceipt>;
}

/**
 * Cooperative takeover & reload coordinator (Spec Section 9.2):
 * - Requests release from active owner over coordination channel.
 * - Active owner settles, commits, detaches, closes extents, releases meta LAST, then replies
 *   with its last commit receipt ONLY AFTER release completes.
 * - Successor retries real physical lease acquisition with bounded backoff within graceMs (1,500 ms).
 * - Timeout NEVER authorizes stealing; returns EBUSY if owner is frozen or flush fails.
 */
export class TakeoverCoordinator {
  private readonly unsubscribe: () => void;
  private responder: OwnerTakeoverResponder | undefined;
  /** Requests this owner joined whose reply is not on the channel yet. */
  private readonly answering = new Set<Promise<void>>();

  constructor(private readonly channel: CoordinationChannel) {
    this.unsubscribe = this.channel.subscribe((msg) => {
      if (msg.kind === "takeover-request") this.answer(msg);
    });
  }

  /**
   * Settles once every takeover request this owner joined has its reply on the channel. An
   * owner announces its retirement, or closes the channel, only after this.
   */
  async answered(): Promise<void> {
    while (this.answering.size > 0) await Promise.allSettled(Array.from(this.answering));
  }

  registerOwner(responder: OwnerTakeoverResponder): void {
    this.responder = responder;
  }

  /**
   * Wait until no owner holds `volumeId`, asking any live owner over the channel to release it,
   * with bounded retry/backoff up to `graceMs` (default 1,500 ms). `probeFree` resolves once the
   * volume is free and fails EBUSY while an owner holds it; it acquires nothing, so a declined
   * takeover leaves nothing to release. `released` is the owner's last commit receipt. An owner
   * frees the volume before it replies, and may free it before it finishes retiring, so a
   * requester that asked an owner waits for that reply until the deadline. An owner that replies
   * busy declines the takeover even after the volume came free or another owner replied released.
   * Without a reply by the deadline, the owner is gone and `released` is absent.
   */
  async requestRelease(
    volumeId: VolumeId,
    requesterId: string,
    probeFree: () => Promise<void>,
    options: { readonly graceMs?: number; readonly retryIntervalMs?: number } = {},
  ): Promise<{ readonly released?: CommitReceipt }> {
    try {
      await probeFree();
      return {};
    } catch (err) {
      if (!(err instanceof VfsErrnoError) || err.errno !== Errno.EBUSY) throw err;
    }

    const graceMs = options.graceMs ?? DEFAULT_TAKEOVER_GRACE_MS;
    const retryMs = Math.max(5, options.retryIntervalMs ?? 25);
    const requestId = `tk-${requesterId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const receiptsByOwner = new Map<string, CommitReceipt>();
    let busyFailure: { readonly refusal: Refusal; readonly reason: string } | undefined;
    const pendingOwners = new Set<string>();
    const settledOwners = new Set<string>();
    const staleOwners = new Set<string>();
    let signalReply: (() => void) | undefined;
    const unsub = this.channel.subscribe((msg) => {
      if (msg.kind === "takeover-request") return;
      if (msg.requestId !== requestId || msg.volumeId !== volumeId) return;
      if (msg.kind === "takeover-ack" && !settledOwners.has(msg.ownerId)) {
        pendingOwners.add(msg.ownerId);
      }
      if (msg.kind === "takeover-ack") return;
      settledOwners.add(msg.ownerId);
      pendingOwners.delete(msg.ownerId);
      if (msg.kind === "takeover-released" && !staleOwners.has(msg.ownerId)) {
        receiptsByOwner.set(
          msg.ownerId,
          newest(receiptsByOwner.get(msg.ownerId), fromWire(msg.receipt)),
        );
      }
      if (msg.kind === "takeover-busy") busyFailure = { refusal: msg.refusal, reason: msg.reason };
      signalReply?.();
    });
    const pause = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        signalReply = () => {
          clearTimeout(t);
          resolve();
        };
      }).finally(() => {
        signalReply = undefined;
      });
    const deadline = Date.now() + graceMs;
    const declined = (failure: { readonly refusal: Refusal; readonly reason: string }) =>
      new TakeoverDeclinedError(
        failure.refusal,
        `Cooperative takeover declined: ${failure.reason}`,
      );
    const markStale = (ownerIds: readonly string[]): void => {
      for (const ownerId of ownerIds) {
        staleOwners.add(ownerId);
        receiptsByOwner.delete(ownerId);
      }
    };
    const latestReceipt = (): CommitReceipt | undefined => {
      let best: CommitReceipt | undefined;
      for (const receipt of receiptsByOwner.values()) best = newest(best, receipt);
      return best;
    };
    /** The volume is free: wait for every acknowledging owner to settle, or until the deadline. */
    const result = async () => {
      while (busyFailure === undefined) {
        if (receiptsByOwner.size > 0 && pendingOwners.size === 0) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await pause(remaining);
      }
      if (busyFailure !== undefined) throw declined(busyFailure);
      const released = pendingOwners.size === 0 ? latestReceipt() : undefined;
      if (released !== undefined) return { released };
      return {};
    };

    try {
      this.channel.postMessage({
        kind: "takeover-request",
        requestId,
        volumeId,
        requesterId,
      });

      while (Date.now() < deadline) {
        if (busyFailure !== undefined) throw declined(busyFailure);
        const alreadyReleased = Array.from(receiptsByOwner.keys());
        if (await isFree(probeFree)) return await result();
        // An owner only broadcasts takeover-released after freeing its lock: if the volume is
        // still busy afterwards, a successor holds it, so those earlier receipts are stale.
        markStale(alreadyReleased);
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await pause(Math.min(retryMs, remaining));
      }
      if (busyFailure !== undefined) throw declined(busyFailure);
      // Final try right at deadline; timeout NEVER steals ownership!
      try {
        await probeFree();
      } catch (err) {
        if (err instanceof VfsErrnoError && err.errno === Errno.EBUSY) {
          throw new TakeoverDeclinedError(
            "unresponsive",
            `Volume ${volumeId} remained busy after ${graceMs} ms takeover grace`,
          );
        }
        throw err;
      }
      return await result();
    } finally {
      unsub();
    }
  }

  close(): void {
    this.responder = undefined;
    this.unsubscribe();
  }

  /** Join a request for a volume this owner holds; `answered` waits until its reply is posted. */
  private answer(req: Extract<CoordinationMessage, { kind: "takeover-request" }>): void {
    const owner = this.responder;
    if (!owner || !owner.ownsVolume(req.volumeId)) return;
    // Announce joining synchronously so requesters wait for every answering owner to finish.
    try {
      this.channel.postMessage({
        kind: "takeover-ack",
        requestId: req.requestId,
        volumeId: req.volumeId,
        ownerId: owner.ownerId,
      });
    } catch {
      return;
    }
    // A channel closed under the reply has no requester left to tell.
    const replied = releaseReply(owner, req)
      .then((reply) => this.channel.postMessage(reply))
      .catch(() => undefined);
    this.answering.add(replied);
    void replied.finally(() => this.answering.delete(replied));
  }
}

/**
 * Owner MUST finish draining, syncing, detaching, closing extents, and releasing meta LAST
 * before broadcasting takeover-released with the old durable watermark.
 */
async function releaseReply(
  owner: OwnerTakeoverResponder,
  req: Extract<CoordinationMessage, { kind: "takeover-request" }>,
): Promise<CoordinationMessage> {
  const addressed = { requestId: req.requestId, volumeId: req.volumeId, ownerId: owner.ownerId };
  try {
    const receipt = await owner.drainAndRelease(req.volumeId);
    return {
      kind: "takeover-released",
      ...addressed,
      receipt: {
        volume: receipt.volume,
        commit: receipt.commit.toString(),
        throughMutation: receipt.throughMutation.toString(),
      },
    };
  } catch (err) {
    return {
      kind: "takeover-busy",
      ...addressed,
      refusal:
        err instanceof TakeoverDeclinedError && err.reason === "declined"
          ? "declined"
          : "flush-failed",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * A retiring owner may still answer for a volume it freed while the next owner answers too.
 * Commits only grow across owners, so the later commit is the one a successor finds.
 */
function newest(known: CommitReceipt | undefined, reply: CommitReceipt): CommitReceipt {
  if (known === undefined || reply.commit > known.commit) return reply;
  return known;
}

function fromWire(receipt: WireCommitReceipt): CommitReceipt {
  return {
    kind: "durable",
    volume: receipt.volume,
    commit: BigInt(receipt.commit),
    throughMutation: BigInt(receipt.throughMutation),
  };
}

async function isFree(probeFree: () => Promise<void>): Promise<boolean> {
  try {
    await probeFree();
    return true;
  } catch (err) {
    if (err instanceof VfsErrnoError && err.errno === Errno.EBUSY) return false;
    throw err;
  }
}
