export const bunWorkers = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

export function workerExitLocks(): LockManager | undefined {
  return (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
}

/** The Worker keeps the page's lock until its realm exits or the page explicitly releases it. */
export function holdWorkerExitLock(
  name: string,
  answer: (held: boolean) => void,
  lost: () => void,
): (() => void) | undefined {
  const locks = workerExitLocks();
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
