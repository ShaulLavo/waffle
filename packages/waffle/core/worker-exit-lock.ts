import { holdLifetimeArm, lifetimeLocks, type LifetimeArm } from "./lifetime.js";

export const bunWorkers = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

export interface HoldWorkerLifetime {
  readonly type: "holdLifetime";
  readonly arm: LifetimeArm;
}

export interface WorkerLifetimeReply {
  readonly type: "worker-lifetime";
  readonly name: string;
  readonly client?: string;
}

/** The page sends no backing until it has identified this incarnation on the anchors. */
export function reportWorkerLifetime(
  { arm }: HoldWorkerLifetime,
  send: (reply: WorkerLifetimeReply) => void,
): void {
  const answer = (client?: string) =>
    send({ type: "worker-lifetime", name: arm.exit, ...(client ? { client } : {}) });
  void holdLifetimeArm(arm, () => false).then(answer, () => answer());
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
