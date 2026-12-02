import { holdLock, maintenanceLock, type StorageLockManager } from "../storage-maintenance.js";
import {
  INDEXEDDB_ARB_LOCK_PREFIX,
  INDEXEDDB_WRITER_LOCK_PREFIX,
  OWNERSHIP_LOST_MESSAGE,
} from "./indexeddb-open.js";
import { existingDatabase } from "./idle-database.js";
import { attemptCleanup, throwCleanupFailures } from "./cleanup.js";
import type { DeleteWorkspaceResult, QueuedWorkspaceDeletion } from "./idle-workspace.js";
import type { OpfsStorage } from "../opfs.js";

const DEFAULT_OPEN_TIMEOUT_MS = 5000;

type OpfsClaim = Exclude<Awaited<ReturnType<typeof OpfsStorage.claimIdle>>, "busy">;
type Scope = "indexeddb" | "all";
type Removed = "deleted" | "missing";

interface Claim {
  readonly opfs?: OpfsClaim;
  assertOwned(): void;
  release(failures: unknown[]): Promise<void>;
}

async function acquireWriter(locks: StorageLockManager, name: string, signal?: AbortSignal) {
  let loss: { readonly error: unknown } | undefined;
  const lease = await holdLock(
    locks,
    INDEXEDDB_WRITER_LOCK_PREFIX + name,
    { mode: "exclusive", ifAvailable: true },
    signal,
    (error) => {
      loss = { error };
    },
  );
  if (lease === "busy") return lease;
  const revoked = (error: unknown) => error instanceof DOMException && error.name === "AbortError";
  return {
    assertOwned() {
      if (loss) throw revoked(loss.error) ? new Error(OWNERSHIP_LOST_MESSAGE) : loss.error;
    },
    async release(failures: unknown[]) {
      try {
        await lease.release();
      } catch (error) {
        if (!loss || !revoked(loss.error)) failures.push(error);
        if (loss) await attemptCleanup(failures, () => locks.query());
      }
    },
  };
}

async function claimWorkspace(
  name: string,
  scope: Scope,
  signal?: AbortSignal,
): Promise<Claim | "busy"> {
  const locks = globalThis.navigator?.locks;
  if (!globalThis.indexedDB || !locks)
    throw new Error("IndexedDB storage requires IndexedDB and Web Locks");
  const maintenance = await maintenanceLock(locks, name, "exclusive", signal);
  if (maintenance === "busy") return "busy";
  const releases = [(failures: unknown[]) => attemptCleanup(failures, () => maintenance.release())];
  const release = async (failures: unknown[]) => {
    for (const retire of releases.toReversed()) await retire(failures);
  };
  let acquired = false;
  const failures: unknown[] = [];
  try {
    let writerFailure: { error: unknown } | undefined;
    const writer = await locks.request(
      INDEXEDDB_ARB_LOCK_PREFIX + name,
      { mode: "shared", ifAvailable: true },
      async (arb) => {
        if (!arb) return "busy" as const;
        try {
          const owned = await acquireWriter(locks, name, signal);
          if (owned !== "busy") releases.push(owned.release);
          return owned;
        } catch (error) {
          writerFailure = { error };
          return "busy" as const;
        }
      },
    );
    if (writerFailure) throw writerFailure.error;
    if (writer === "busy") return "busy";
    const opfs = scope === "all" ? await claimOpfs(name, signal) : undefined;
    if (opfs === "busy") return "busy";
    if (opfs) releases.push((failures) => attemptCleanup(failures, () => opfs.release()));
    acquired = true;
    return { opfs, release, assertOwned: writer.assertOwned };
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    if (!acquired) await release(failures);
    throwCleanupFailures(failures, "Idle workspace claim failed");
  }
}

async function claimOpfs(name: string, signal?: AbortSignal): Promise<OpfsClaim | "busy"> {
  const { OpfsStorage } = await import("../opfs.js");
  return OpfsStorage.claimIdle(name, { signal });
}

export interface IdleInspection {
  /** Inspection cancellation never releases claims while a native operation is in flight. */
  readonly signal: AbortSignal;
  readonly opfs?: OpfsClaim;
  openDatabase(): Promise<IDBDatabase | undefined>;
  closeDatabase(database?: IDBDatabase): void;
  assertOwned(): void;
  finishInspection(): void;
  failOpening(error: unknown): void;
  keepClaim(): Claim;
}

type IdleInspectionOptions = { readonly signal?: AbortSignal; readonly openTimeoutMs?: number };

function startInspection<T>(
  name: string,
  scope: Scope,
  options: IdleInspectionOptions,
  work: (inspection: IdleInspection) => Promise<T>,
) {
  const timeout = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
  if (!Number.isFinite(timeout) || timeout < 0 || timeout > 2147483647)
    throw new RangeError("openTimeoutMs must be between 0 and 2147483647");
  const ready = Promise.withResolvers<T | "busy">();
  const finished = async (): Promise<T | "busy"> => {
    const claim = await claimWorkspace(name, scope, options.signal);
    if (claim === "busy") return claim;
    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    const timer = setTimeout(() => {
      ready.resolve("busy");
      controller.abort(new Error("Idle workspace inspection timed out"));
    }, timeout);
    const onAbort = () => ready.reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const stop = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    let keepClaim = false;
    const failures: unknown[] = [];
    const check = () => {
      signal.throwIfAborted();
      claim.assertOwned();
    };
    const closeDatabase = (database?: IDBDatabase) => {
      try {
        database?.close();
      } catch (error) {
        keepClaim = true;
        throw error;
      }
    };
    try {
      check();
      return await work({
        signal,
        opfs: claim.opfs,
        async openDatabase() {
          check();
          const database = await existingDatabase(name);
          try {
            check();
            return database;
          } catch (error) {
            closeDatabase(database);
            throw error;
          }
        },
        closeDatabase,
        assertOwned: claim.assertOwned,
        finishInspection() {
          check();
          stop();
        },
        failOpening: ready.reject,
        keepClaim() {
          check();
          keepClaim = true;
          return claim;
        },
      });
    } catch (error) {
      failures.push(error);
      throw error;
    } finally {
      stop();
      if (!keepClaim) await claim.release(failures);
      throwCleanupFailures(failures, "Idle workspace inspection failed");
    }
  };
  const completion = finished();
  void completion.then(ready.resolve, ready.reject);
  return { ready, completion };
}

export function inspectIdle<T>(
  name: string,
  scope: Scope,
  options: IdleInspectionOptions,
  work: (inspection: IdleInspection) => Promise<T>,
): Promise<T | "busy"> {
  return startInspection(name, scope, options, work).ready.promise;
}

export function inspectAndDelete<T extends Removed | "readable">(
  name: string,
  scope: Scope,
  options: IdleInspectionOptions & { readonly busyOnBlock?: boolean },
  work: (inspection: IdleInspection, blocked: () => void) => Promise<T>,
): Promise<DeleteWorkspaceResult | T> {
  const outcome = Promise.withResolvers<DeleteWorkspaceResult | T>();
  const { ready, completion } = startInspection(name, scope, options, (inspection) =>
    work(inspection, () => {
      if (options.busyOnBlock) return outcome.resolve("busy");
      outcome.resolve(queuedDeletion(completion.then(assertRemoved)));
    }),
  );
  void ready.promise.then(outcome.resolve, outcome.reject);
  return outcome.promise;
}

function assertRemoved(result: Removed | "busy" | "readable"): Removed {
  if (result === "deleted" || result === "missing") return result;
  throw new Error("Queued workspace deletion did not settle");
}

function queuedDeletion<T extends Removed>(settled: Promise<T>): QueuedWorkspaceDeletion<T> {
  // The caller observes deferred errors through settled. The browser may reject before they attach.
  void settled.catch(() => {});
  return { status: "queued", settled };
}

export function deleteFromHandle(work: (blocked: () => void) => Promise<"deleted">): {
  result: Promise<"deleted" | QueuedWorkspaceDeletion<"deleted">>;
  settled: Promise<"deleted">;
} {
  const outcome = Promise.withResolvers<"deleted" | QueuedWorkspaceDeletion<"deleted">>();
  const settled = work(() => outcome.resolve(queuedDeletion(settled)));
  void settled.then(outcome.resolve, outcome.reject);
  return { result: outcome.promise, settled };
}

export function deleteNative(name: string, blocked?: () => void): Promise<Removed> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onblocked = () => blocked?.();
    request.onsuccess = (event) =>
      resolve(event && "oldVersion" in event && event.oldVersion === 0 ? "missing" : "deleted");
    request.onerror = () => reject(request.error ?? new Error("IndexedDB deletion failed"));
  });
}
