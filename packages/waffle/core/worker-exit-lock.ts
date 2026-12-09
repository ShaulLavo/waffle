import { objectFreeze } from "../proc/intrinsics/core.ts";
import { holdLifetimeArm, lifetimeLocks, type LifetimeArm } from "./lifetime.js";

export const bunWorkers = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

/** The `type` of the page-to-worker hold request and of the worker's reply naming its incarnation. */
export const WorkerLifetimeType = objectFreeze({
  HOLD: "holdLifetime",
  REPORT: "worker-lifetime",
});

export interface HoldWorkerLifetime {
  readonly type: typeof WorkerLifetimeType.HOLD;
  readonly arm: LifetimeArm;
}

export interface WorkerLifetimeReply {
  readonly type: typeof WorkerLifetimeType.REPORT;
  readonly name: string;
  readonly client?: string;
}

/** The page sends no backing until it has identified this incarnation on the anchors. */
export function reportWorkerLifetime(
  { arm }: HoldWorkerLifetime,
  send: (reply: WorkerLifetimeReply) => void,
): Promise<void> {
  const answer = (client?: string) =>
    send({ type: WorkerLifetimeType.REPORT, name: arm.exit, ...(client ? { client } : {}) });
  return holdLifetimeArm(arm, () => false).then(answer, () => answer());
}

/** Start holding a guest Worker's lifetime arm, returning a promise that resolves when reported. */
export function startWorkerLifetime(
  arm: LifetimeArm | undefined,
  send: (reply: WorkerLifetimeReply) => void,
): Promise<void> | undefined {
  if (!arm) return undefined;
  const ready = reportWorkerLifetime({ type: WorkerLifetimeType.HOLD, arm }, send);
  ready.catch(() => {});
  return ready;
}

/** Wait for a started lifetime handshake unless startup is cancelled first. */
export function awaitWorkerLifetime(
  ready: Promise<void> | undefined,
  cancelled: Promise<void>,
): Promise<void> | undefined {
  return ready && Promise.race([ready, cancelled]);
}

/** Loss notification for caller-owned VFS clients. This lock does not prove exit. */
export function holdWorkerExitLock(
  name: string,
  answer: (held: boolean) => void,
  lost: () => void,
): (() => void) | undefined {
  const locks = lifetimeLocks();
  if (!locks) {
    answer(false);
    return;
  }
  const release = Promise.withResolvers<void>();
  let held = false;
  void locks
    .request(name, () => {
      held = true;
      answer(true);
      return release.promise;
    })
    .catch(() => {
      if (held) lost();
      else answer(false);
    });
  return release.resolve;
}
