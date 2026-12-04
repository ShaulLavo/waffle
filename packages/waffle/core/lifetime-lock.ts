/**
 * A lifetime lock proves that a Worker's thread exited, however it exited. The Worker holds a
 * uniquely named Web Lock until its thread ends; a peer's request for that name is granted only
 * then, like a Linux pidfd turning readable or Zircon's ZX_PROCESS_TERMINATED signal. Bun has no
 * Web Locks. The holder and the waiter must share one LockManager (same origin).
 */
export function lifetimeLocks(): LockManager | undefined {
  return (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
}

/**
 * Take `name` and hold it until this thread exits. Resolves `true` once held, `false` when
 * someone already holds it (the waiter took it first, so this incarnation is retired).
 */
export function holdLifetimeLock(name: string): Promise<boolean> {
  const locks = lifetimeLocks();
  if (!locks) return Promise.reject(new Error("Web Locks API is unavailable"));
  const held = Promise.withResolvers<boolean>();
  locks
    .request(name, { ifAvailable: true }, (lock) => {
      held.resolve(lock !== null);
      if (!lock) return undefined;
      return new Promise<never>(() => {});
    })
    .catch(held.reject);
  return held.promise;
}
