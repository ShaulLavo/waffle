/** Shared runtime connections permit takeover; exclusive inspection cannot be stolen. */
export interface StorageLockManager {
  query(): Promise<unknown>;
  request<T>(
    name: string,
    options:
      | { mode: "exclusive"; steal: true }
      | { mode: "exclusive" | "shared"; ifAvailable: true }
      | { mode: "exclusive" | "shared"; signal?: AbortSignal },
    callback: (lock: unknown | null) => Promise<T>,
  ): Promise<T>;
}

interface MaintenanceLease {
  release(): Promise<void>;
}

export async function releasedAtBroker(
  locks: Pick<StorageLockManager, "query">,
  lifetime: Promise<unknown>,
): Promise<void> {
  await lifetime;
  // Chromium orders this reply after the earlier associated lock-handle closure.
  // Snapshot contents may include unrelated owners and are deliberately unused.
  await locks.query();
}

export async function maintenanceLock(
  locks: StorageLockManager,
  name: string,
  mode: "shared" | "exclusive",
  signal?: AbortSignal,
  onWaiting?: () => void,
  wait = true,
): Promise<MaintenanceLease | "busy"> {
  const lease = await requestMaintenance(locks, name, { mode, ifAvailable: true }, signal);
  if (lease !== "busy" || mode === "exclusive" || !wait) return lease;
  try {
    onWaiting?.();
  } catch {
    /* Observers do not own the lock. */
  }
  return requestMaintenance(locks, name, { mode: "shared", signal }, signal);
}

/** Acquires the exclusive maintenance lock, optionally waiting to drain live shared holders. */
export async function exclusiveMaintenanceLock(
  locks: StorageLockManager,
  name: string,
  wait: boolean,
  signal?: AbortSignal,
  onWaiting?: () => void,
): Promise<MaintenanceLease | "busy"> {
  const lease = await requestMaintenance(
    locks,
    name,
    { mode: "exclusive", ifAvailable: true },
    signal,
  );
  if (lease !== "busy" || !wait) return lease;
  try {
    onWaiting?.();
  } catch {
    /* Observers do not own the lock. */
  }
  return requestMaintenance(locks, name, { mode: "exclusive", signal }, signal);
}

function requestMaintenance(
  locks: StorageLockManager,
  name: string,
  options: Parameters<StorageLockManager["request"]>[1],
  signal?: AbortSignal,
): Promise<MaintenanceLease | "busy"> {
  return holdLock(locks, `bun-wasm:filesystem:indexeddb-maintenance:${name}`, options, signal);
}

/** A store's held claim to delete a workspace; nothing is removed until remove(). */
export interface DeletionClaim {
  remove(): Promise<"deleted" | "missing">;
  release(): Promise<void>;
}
/** A store this context cannot use holds no workspace to delete. */
export const NOTHING_TO_DELETE: DeletionClaim = {
  remove: () => Promise.resolve("missing"),
  release: () => Promise.resolve(),
};

/** Holds a Web Lock until release(); "busy" when an ifAvailable request finds it taken. */
export async function holdLock(
  locks: StorageLockManager,
  lockName: string,
  options: Parameters<StorageLockManager["request"]>[1],
  signal?: AbortSignal,
): Promise<MaintenanceLease | "busy"> {
  signal?.throwIfAborted();
  const ready = Promise.withResolvers<MaintenanceLease | "busy">();
  const held = Promise.withResolvers<void>();
  let released: Promise<void> | undefined;
  const lifetime = locks.request(lockName, options, async (lock) => {
    if (signal?.aborted) {
      ready.reject(signal.reason);
      return;
    }
    if (lock === null) {
      ready.resolve("busy");
      return;
    }
    ready.resolve({
      release() {
        held.resolve();
        return (released ??= releasedAtBroker(locks, lifetime));
      },
    });
    await held.promise;
  });
  void lifetime.catch(ready.reject);
  return ready.promise;
}
