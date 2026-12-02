import { Errno, VfsErrnoError } from "../errno.js";
import type { VolumeId } from "../types.js";

export const DEFAULT_TAKEOVER_GRACE_MS = 1_500;

export class TakeoverDeclinedError extends VfsErrnoError {
  readonly reason: "flush-failed" | "unresponsive";
  constructor(reason: "flush-failed" | "unresponsive", message: string) {
    super(Errno.EBUSY, message);
    this.reason = reason;
  }
}

export type CoordinationMessage =
  | {
      readonly kind: "takeover-request";
      readonly requestId: string;
      readonly volumeId: VolumeId;
      readonly requesterId: string;
    }
  | {
      readonly kind: "takeover-released";
      readonly requestId: string;
      readonly volumeId: VolumeId;
      readonly ownerId: string;
      readonly durableWatermark: string; // decimal bigint
    }
  | {
      readonly kind: "takeover-busy";
      readonly requestId: string;
      readonly volumeId: VolumeId;
      readonly ownerId: string;
      readonly reason: string;
    };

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
  if (typeof BroadcastChannel === "undefined") return undefined;
  const channel = new BroadcastChannel(name);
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
   * detach mounts -> close extents -> release meta last. Returns durable watermark ONLY AFTER release.
   */
  drainAndRelease(volumeId: VolumeId): Promise<bigint>;
}

/**
 * Cooperative takeover & reload coordinator (Spec Section 9.2):
 * - Requests release from active owner over coordination channel.
 * - Active owner settles, commits, detaches, closes extents, releases meta LAST, then replies
 *   with durableWatermark ONLY AFTER release completes.
 * - Successor retries real physical lease acquisition with bounded backoff within graceMs (1,500 ms).
 * - Timeout NEVER authorizes stealing; returns EBUSY if owner is frozen or flush fails.
 */
export class TakeoverCoordinator {
  private readonly unsubscribe: () => void;
  private responder: OwnerTakeoverResponder | undefined;

  constructor(private readonly channel: CoordinationChannel) {
    this.unsubscribe = this.channel.subscribe((msg) => {
      if (msg.kind === "takeover-request") {
        void this.handleTakeoverRequest(msg);
      }
    });
  }

  registerOwner(responder: OwnerTakeoverResponder): void {
    this.responder = responder;
  }

  unregisterOwner(): void {
    this.responder = undefined;
  }

  /**
   * Attempt to acquire a volume via `tryAcquire`, requesting cooperative takeover from any
   * live owner if initially busy, with bounded retry/backoff up to `graceMs` (default 1,500 ms).
   */
  async acquireWithTakeover<T>(
    volumeId: VolumeId,
    requesterId: string,
    tryAcquire: () => Promise<T>,
    options: { readonly graceMs?: number; readonly retryIntervalMs?: number } = {},
  ): Promise<{ readonly acquired: T; readonly previousWatermark?: bigint }> {
    try {
      return { acquired: await tryAcquire() };
    } catch (err) {
      if (!(err instanceof VfsErrnoError) || err.errno !== Errno.EBUSY) throw err;
    }

    const graceMs = options.graceMs ?? DEFAULT_TAKEOVER_GRACE_MS;
    const retryMs = Math.max(5, options.retryIntervalMs ?? 25);
    const requestId = `tk-${requesterId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    let releasedWatermark: bigint | undefined;
    let busyFailure: string | undefined;
    let signalRelease: (() => void) | undefined;
    const unsub = this.channel.subscribe((msg) => {
      if (msg.requestId !== requestId || msg.volumeId !== volumeId) return;
      if (msg.kind === "takeover-released") {
        releasedWatermark = BigInt(msg.durableWatermark);
        signalRelease?.();
      } else if (msg.kind === "takeover-busy") {
        busyFailure = msg.reason;
        signalRelease?.();
      }
    });

    try {
      this.channel.postMessage({
        kind: "takeover-request",
        requestId,
        volumeId,
        requesterId,
      });

      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline) {
        if (busyFailure !== undefined) {
          throw new TakeoverDeclinedError(
            "flush-failed",
            `Cooperative takeover declined: ${busyFailure}`,
          );
        }
        const attempt = await tryAcquireUnlessBusy(tryAcquire);
        if (attempt.ok) {
          return {
            acquired: attempt.value,
            ...(releasedWatermark !== undefined ? { previousWatermark: releasedWatermark } : {}),
          };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, Math.min(retryMs, remaining));
          signalRelease = () => {
            clearTimeout(t);
            resolve();
          };
        });
        signalRelease = undefined;
      }
      // Final try right at deadline; timeout NEVER steals ownership!
      try {
        const acquired = await tryAcquire();
        return {
          acquired,
          ...(releasedWatermark !== undefined ? { previousWatermark: releasedWatermark } : {}),
        };
      } catch (err) {
        if (err instanceof VfsErrnoError && err.errno === Errno.EBUSY) {
          throw new TakeoverDeclinedError(
            "unresponsive",
            `Volume ${volumeId} remained busy after ${graceMs} ms takeover grace`,
          );
        }
        throw err;
      }
    } finally {
      unsub();
    }
  }

  close(): void {
    this.responder = undefined;
    this.unsubscribe();
  }

  private async handleTakeoverRequest(
    req: Extract<CoordinationMessage, { kind: "takeover-request" }>,
  ): Promise<void> {
    const owner = this.responder;
    if (!owner || !owner.ownsVolume(req.volumeId)) return;
    try {
      // Owner MUST finish draining, syncing, detaching, closing extents, and releasing meta LAST
      // before broadcasting takeover-released with the old durable watermark.
      const watermark = await owner.drainAndRelease(req.volumeId);
      this.channel.postMessage({
        kind: "takeover-released",
        requestId: req.requestId,
        volumeId: req.volumeId,
        ownerId: owner.ownerId,
        durableWatermark: watermark.toString(),
      });
    } catch (err) {
      this.channel.postMessage({
        kind: "takeover-busy",
        requestId: req.requestId,
        volumeId: req.volumeId,
        ownerId: owner.ownerId,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

async function tryAcquireUnlessBusy<T>(
  tryAcquire: () => Promise<T>,
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false }> {
  try {
    return { ok: true, value: await tryAcquire() };
  } catch (err) {
    if (err instanceof VfsErrnoError && err.errno === Errno.EBUSY) return { ok: false };
    throw err;
  }
}
