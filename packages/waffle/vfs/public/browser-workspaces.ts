import type { DiskfsDriver } from "../diskfs/engine.js";
import {
  WORKSPACE_CATALOG_NAME,
  WORKSPACE_CATALOG_STORE,
  catalogFailure,
  isPendingRemoval,
  isVisibleRow,
  rowInfo,
  type CatalogRow,
} from "../diskfs/workspace-catalog.js";
import { IdbTxMode, workspaceDatabaseName } from "../diskfs/workspace-database.js";
import { heldWorkspaceLocks, workspaceLockName } from "../diskfs/workspace-lock.js";
import { Errno, VfsErrnoError } from "../errno.js";
import {
  removalFinished,
  type RemoveExtentContext,
  type RemovalSlotStates,
  type TombstoneRemovalBackend,
} from "../ownership/removal.js";
import {
  TakeoverCoordinator,
  type CoordinationChannel,
  WORKSPACE_TAKEOVER_CHANNEL,
  broadcastCoordination,
  consentToRelease,
  releaseTimeout,
} from "../ownership/takeover.js";
import type {
  WorkspaceId,
  WorkspaceInfo,
  WorkspaceMetadata,
  WorkspaceReleaseHandler,
  WorkspaceSession,
  WorkspacesApi,
} from "./types.js";
import {
  closeAbandonedSession,
  createWorkspacesApi,
  startOpen,
  type WorkspaceOpenOptions,
  type VolumeLeaseProvider,
  type WorkspaceCatalogStore,
} from "./workspaces.js";

const DEFAULT_DELETE_TIMEOUT_MS = 1_000;

export interface BrowserWorkspacesOptions {
  /** BroadcastChannel name carrying takeover requests between owners. */
  readonly channelName?: string;
  /**
   * Maximum time to wait for a blocked or Firefox-stalled `indexedDB.deleteDatabase` before
   * returning `{ status: "queued", settled }` with the exclusive workspace lock still held.
   */
  readonly deleteTimeoutMs?: number;
}

function settle<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Async, so an `indexedDB.open` that throws synchronously rejects like any other failure. */
async function openCatalogDatabase(): Promise<IDBDatabase> {
  const request = indexedDB.open(WORKSPACE_CATALOG_NAME, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(WORKSPACE_CATALOG_STORE);
  return settle(request);
}

function deleteDatabase(name: string, context?: RemoveExtentContext): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    let settled = false;
    let signaled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = (): void => {
      if (timer !== undefined) clearTimeout(timer);
    };
    const signalBlocked = (): void => {
      if (settled || signaled) return;
      signaled = true;
      clearTimer();
      context?.onBlocked?.();
    };
    if (context?.onBlocked && context.timeoutMs !== undefined) {
      timer = setTimeout(signalBlocked, Math.max(0, context.timeoutMs));
    }
    request.onblocked = signalBlocked;
    request.onsuccess = () => {
      settled = true;
      clearTimer();
      resolve();
    };
    request.onerror = () => {
      settled = true;
      clearTimer();
      reject(request.error ?? new VfsErrnoError(Errno.EIO, `Failed to delete ${name}`));
    };
  });
}

function deleteDatabaseBounded(name: string, timeoutMs: number): Promise<void> {
  const outcome = Promise.withResolvers<void>();
  const completion = deleteDatabase(name, {
    onBlocked: () => outcome.resolve(),
    timeoutMs,
  });
  void completion.then(outcome.resolve, outcome.reject);
  void completion.catch(() => {});
  return outcome.promise;
}

async function retention(): Promise<WorkspaceInfo["retention"]> {
  const persisted = await globalThis.navigator?.storage?.persisted?.().catch(() => undefined);
  if (persisted === undefined) return "unknown";
  return persisted ? "persistent" : "best-effort";
}

/**
 * Take the workspace's exclusive Web Lock, failing EBUSY at once unless `wait`; the IndexedDB disk
 * uses the same name. `onLocked` runs inside the lock's callback, before the caller can do
 * anything under it.
 */
function lockWorkspace(
  id: WorkspaceId,
  options: { readonly wait: boolean; readonly onLocked?: () => void },
): Promise<() => Promise<void>> {
  const acquired = Promise.withResolvers<() => Promise<void>>();
  const released = Promise.withResolvers<void>();
  const done = navigator.locks.request(
    workspaceLockName(id),
    { mode: "exclusive", ifAvailable: !options.wait },
    (lock) => {
      if (!lock) {
        acquired.reject(new VfsErrnoError(Errno.EBUSY, `Workspace ${id} is open`));
        return;
      }
      options.onLocked?.();
      acquired.resolve(() => {
        released.resolve();
        return done.then(() => undefined);
      });
      return released.promise;
    },
  );
  void done.catch(acquired.reject);
  return acquired.promise;
}

/** Probe whether an exclusive owner holds `id`; shared probes never conflict with each other. */
function probeWorkspaceFree(id: WorkspaceId): Promise<void> {
  return navigator.locks.request(
    workspaceLockName(id),
    { mode: "shared", ifAvailable: true },
    (lock) => {
      if (!lock) throw new VfsErrnoError(Errno.EBUSY, `Workspace ${id} is open`);
    },
  );
}

/** Whether `row`'s removal published DELETED in both slots, so its database is gone. */
const rowRemovalFinished = (row: CatalogRow): boolean =>
  row.slots !== undefined && removalFinished(row.slots);

/**
 * Fail UNSUPPORTED_FORMAT, before any slot is published, for a volume on a newer control schema,
 * leaving the row and its tombstone for a build that can read it. Once both slots read DELETED
 * the database is gone, so there is nothing left to read.
 */
async function refuseNewerVolume(id: WorkspaceId, row: CatalogRow): Promise<void> {
  if (rowRemovalFinished(row)) return;
  const { refuseNewerSchemaRemoval } = await import("./browser-workspace-disk.js");
  await refuseNewerSchemaRemoval(workspaceDatabaseName(id));
}

/** `row`'s workspace after `change`, for a published row; anything else fails ENOENT. */
function changedInfo(
  id: WorkspaceId,
  row: CatalogRow | undefined,
  change: (info: WorkspaceInfo) => WorkspaceInfo,
): WorkspaceInfo {
  if (!isVisibleRow(row)) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`);
  return change(rowInfo(row));
}

/** Read, change and write one row in a single transaction; a failed change writes nothing. */
function updateRow(
  db: IDBDatabase,
  id: WorkspaceId,
  change: (info: WorkspaceInfo) => WorkspaceInfo,
): Promise<WorkspaceInfo> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(WORKSPACE_CATALOG_STORE, IdbTxMode.READWRITE, {
      durability: "strict",
    });
    const store = tx.objectStore(WORKSPACE_CATALOG_STORE);
    const read = store.get(id) as IDBRequest<CatalogRow | undefined>;
    let next: WorkspaceInfo | undefined;
    let failure: unknown;
    read.onsuccess = () => {
      try {
        next = changedInfo(id, read.result, change);
        store.put({ ...read.result!, info: next }, id);
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    tx.oncomplete = () => resolve(next!);
    tx.onabort = () => reject(failure ?? tx.error ?? "Catalog write aborted");
  });
}

/** IndexedDB catalog: `list()` and `inspect()` read only these rows, never a disk or a lock. */
function createCatalog(deleteTimeoutMs: number): WorkspaceCatalogStore & {
  get(id: WorkspaceId): Promise<CatalogRow | undefined>;
  put(row: CatalogRow): Promise<void>;
} {
  let database: Promise<IDBDatabase> | undefined;
  const connect = (): Promise<IDBDatabase> =>
    (database ??= openCatalogDatabase().catch((error: unknown) => {
      database = undefined;
      throw error;
    }));
  const transact = async <T>(
    mode: IDBTransactionMode,
    body: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> => {
    // One errno boundary for the connection and the transaction alike.
    try {
      const db = await connect();
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(WORKSPACE_CATALOG_STORE, mode, { durability: "strict" });
        const request = body(tx.objectStore(WORKSPACE_CATALOG_STORE));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error ?? "Catalog write aborted");
      });
    } catch (error) {
      throw catalogFailure(error);
    }
  };
  const get = (id: WorkspaceId): Promise<CatalogRow | undefined> =>
    transact(IdbTxMode.READONLY, (store) => store.get(id) as IDBRequest<CatalogRow | undefined>);
  const put = async (row: CatalogRow): Promise<void> => {
    await transact(IdbTxMode.READWRITE, (store) => store.put(row, row.info.id));
  };
  /**
   * Delete a draft's storage, then its row, under the workspace lock and from a row read there,
   * so a removal sweep finishing the same draft can never write the row back once it is gone. A
   * volume on a newer control schema fails UNSUPPORTED_FORMAT first, keeping its storage and row.
   */
  const deleteDraftRecord = async (id: WorkspaceId): Promise<void> => {
    const release = await lockWorkspace(id, { wait: true });
    try {
      const row = await get(id);
      if (!row) return;
      await refuseNewerVolume(id, row);
      if (!rowRemovalFinished(row)) {
        await deleteDatabaseBounded(workspaceDatabaseName(id), deleteTimeoutMs);
      }
      await transact(IdbTxMode.READWRITE, (store) => store.delete(id));
    } finally {
      await release();
    }
  };
  const issue = async (
    workspaceName: string,
    state: CatalogRow["state"],
    metadata: WorkspaceMetadata,
  ) => {
    const info: WorkspaceInfo = {
      id: crypto.randomUUID(),
      name: workspaceName,
      backend: "indexeddb",
      format: "waffle-diskfs-v1",
      retention: await retention(),
      metadata,
      metadataVersion: 1,
    };
    await put({ info, state: "draft" });
    try {
      const { openWorkspaceDisk } = await import("./browser-workspace-disk.js");
      const driver = await openWorkspaceDisk(info.id, {
        create: true,
        readOnly: false,
        wait: false,
      });
      await driver.release();
    } catch (error) {
      await deleteDraftRecord(info.id).catch(() => undefined);
      throw error;
    }
    if (state === "active") await put({ info, state });
    return info;
  };
  return {
    get,
    put,
    deleteDraftRecord,
    createRecord: (workspaceName, metadata) => issue(workspaceName, "active", metadata),
    createDraftRecord: (workspaceName) => issue(workspaceName, "draft", {}),
    async updateRecord(id, change) {
      try {
        return await updateRow(await connect(), id, change);
      } catch (error) {
        throw catalogFailure(error);
      }
    },
    async listRecords() {
      const rows = await transact(
        IdbTxMode.READONLY,
        (store) => store.getAll() as IDBRequest<CatalogRow[]>,
      );
      return {
        records: rows.filter(isVisibleRow).map(rowInfo),
        pendingRemovals: rows.filter(isPendingRemoval).map((row) => row.info.id),
      };
    },
    async getRecord(id) {
      const row = await get(id);
      return isVisibleRow(row) ? rowInfo(row) : undefined;
    },
    publishImportedRecord: (info) => put({ info, state: "active" }),
  };
}

/** The session's release handler and its checked timeout, resolved once when it opens. */
interface SessionRelease {
  readonly handler: WorkspaceReleaseHandler | undefined;
  readonly timeoutMs: number;
}

/**
 * Answer takeover requests for an open session: ask its release handler first, one round at a time, while the session
 * is still open, then close it and report the commit its release left durable. A declined
 * request keeps the session open; it and a release that left no commit reply busy. The channel
 * stays open until every joined request's reply is posted on it.
 */
function serveTakeover(
  name: string,
  session: WorkspaceSession,
  driver: DiskfsDriver,
  release: SessionRelease,
): WorkspaceSession {
  const channel = broadcastCoordination(name);
  if (!channel) return session;
  try {
    return serveOnChannel(channel, session, driver, release);
  } catch (error) {
    // Setup failed after the channel opened; the caller closes the session.
    channel.close();
    throw error;
  }
}

function serveOnChannel(
  channel: CoordinationChannel,
  session: WorkspaceSession,
  driver: DiskfsDriver,
  release: SessionRelease,
): WorkspaceSession {
  const coordinator = new TakeoverCoordinator(channel);
  const { handler, timeoutMs } = release;
  let closing: Promise<void> | undefined;
  let closed = false;
  let retiring: Promise<void> | undefined;
  let consenting: Promise<void> | undefined;
  // Concurrent requests join the round in flight. A declined round is forgotten so a later
  // request asks again; a released one stays settled while the session closes.
  const consent = (): Promise<void> => {
    if (!handler || closing) return Promise.resolve();
    consenting ??= consentToRelease(handler, session.volume, timeoutMs).catch((error: unknown) => {
      consenting = undefined;
      throw error;
    });
    return consenting;
  };
  const closeSession = (): Promise<void> =>
    (closing ??= session.close().finally(() => {
      closed = true;
    }));
  const retireChannel = (): Promise<void> =>
    (retiring ??= closeSession()
      .catch(() => undefined)
      .then(() => coordinator.answered())
      .then(() => {
        coordinator.close();
        channel.close();
      }));
  coordinator.registerOwner({
    ownerId: crypto.randomUUID(),
    ownsVolume: (volume) => volume === session.volume && !closed,
    drainAndRelease: async () => {
      await consent();
      void retireChannel();
      await closeSession();
      const receipt = driver.releaseReceipt;
      if (!receipt) throw new VfsErrnoError(Errno.EIO, "The workspace's final commit failed");
      return receipt;
    },
  });
  return { ...session, close: () => closeSession().finally(retireChannel) };
}

/**
 * Browser-backed workspaces: an IndexedDB catalog, diskfs volumes on `IndexedDbExtentDisk`
 * under the workspace's exclusive Web Lock, takeover over `BroadcastChannel`, and tombstoned
 * removal that deletes the volume's database while the catalog row keeps the anchor.
 */
export function createBrowserWorkspacesApi(options: BrowserWorkspacesOptions = {}): WorkspacesApi {
  const channelName = options.channelName ?? WORKSPACE_TAKEOVER_CHANNEL;
  const deleteTimeoutMs = options.deleteTimeoutMs ?? DEFAULT_DELETE_TIMEOUT_MS;
  if (!Number.isFinite(deleteTimeoutMs) || deleteTimeoutMs < 0) {
    throw new VfsErrnoError(
      Errno.EINVAL,
      "BrowserWorkspacesOptions.deleteTimeoutMs must be a non-negative finite number",
    );
  }
  const catalog = createCatalog(deleteTimeoutMs);
  /** The driver under each workspace's exclusive lease, only while the lease is held. */
  const leased = new Map<WorkspaceId, DiskfsDriver>();

  const leaseProvider: VolumeLeaseProvider = {
    async acquire(id, { tryOnly, readOnly, signal }) {
      const { openWorkspaceDisk } = await import("./browser-workspace-disk.js");
      const driver = await openWorkspaceDisk(id, {
        create: false,
        readOnly,
        wait: !tryOnly,
        ...(signal ? { signal } : {}),
      });
      leased.set(id, driver);
      return {
        volumeId: id,
        driver,
        async syncBeforeRelease() {
          const receipt = await driver.sync(0n);
          return receipt.kind === "durable" ? receipt.commit : 0n;
        },
        releaseLease: () => driver.release().finally(() => leased.delete(id)),
      };
    },
  };

  const removalBackend: TombstoneRemovalBackend = {
    async openExclusiveExisting(id, onLocked) {
      const release = await lockWorkspace(id, { wait: false, ...(onLocked ? { onLocked } : {}) });
      const row = await catalog.get(id).catch(async (error: unknown) => {
        await release();
        throw error;
      });
      if (!row) {
        await release();
        throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`);
      }
      await refuseNewerVolume(id, row).catch(async (error: unknown) => {
        await release();
        throw error;
      });
      let slots = row.slots ?? (["active", "active"] as const);
      return {
        volumeId: id,
        readLifecycleSlots: async () => slots,
        async publishLifecycleSlot(slot, state) {
          const next: RemovalSlotStates = slot === 0 ? [state, slots[1]] : [slots[0], state];
          // A tombstone keeps the id, never the app's metadata.
          const info = { ...row.info, metadata: {} };
          await catalog.put({ info, state: row.state, slots: next });
          slots = next;
        },
        listExtentIds: async () => [0],
        removeExtent: (_extentId, context) =>
          deleteDatabase(workspaceDatabaseName(id), {
            ...(context?.onBlocked ? { onBlocked: context.onBlocked } : {}),
            timeoutMs: context?.timeoutMs ?? deleteTimeoutMs,
          }),
        closeRetainingAnchor: () => release(),
      };
    },
  };

  const coordinationChannel = broadcastCoordination(channelName);
  /** Held by some owner, minus the leases this API object holds itself. */
  const heldElsewhere = async (): Promise<ReadonlySet<WorkspaceId>> => {
    const held = await heldWorkspaceLocks();
    return new Set(Array.from(held).filter((id) => !leased.has(id)));
  };

  /** Open through the core API and answer takeover requests; `settleOpen` owns settlement. */
  const openServed = async (
    id: WorkspaceId,
    options: WorkspaceOpenOptions,
  ): Promise<WorkspaceSession> => {
    // Takeover settings are read and checked before the open holds anything.
    const release = { handler: options.onReleaseRequest, timeoutMs: releaseTimeout(options) };
    const session = await api.open(id, options);
    try {
      // The session holds the workspace's exclusive lease, so the leased driver is its own.
      return serveTakeover(channelName, session, leased.get(id)!, release);
    } catch (error) {
      closeAbandonedSession(session);
      throw error;
    }
  };

  const api = createWorkspacesApi({
    catalog,
    leaseProvider,
    removalBackend,
    heldElsewhere,
    ...(coordinationChannel
      ? { takeover: { channel: coordinationChannel, probeFree: probeWorkspaceFree } }
      : {}),
  });
  return {
    ...api,
    open: (id, openOptions) => startOpen(openOptions, (options) => openServed(id, options)),
  };
}

let defaultApi: WorkspacesApi | undefined;

/**
 * Call `use` on the page's API, built on first use. A failure to build it (a `BroadcastChannel`
 * the page cannot construct, say) rejects the returned promise rather than throwing.
 */
const browserApi = (): WorkspacesApi => (defaultApi ??= createBrowserWorkspacesApi());

function withBrowserApi<T>(use: (api: WorkspacesApi) => Promise<T>): Promise<T> {
  try {
    return use(browserApi());
  } catch (error) {
    return Promise.reject(error as Error);
  }
}

/** The page's workspaces. Nothing touches IndexedDB, locks or channels until the first call. */
export const workspaces: WorkspacesApi = {
  create: (options) => withBrowserApi((api) => api.create(options)),
  list: (options) => withBrowserApi((api) => api.list(options)),
  inspect: (id, options) => withBrowserApi((api) => api.inspect(id, options)),
  setMetadata: (id, metadata, options) =>
    withBrowserApi((api) => api.setMetadata(id, metadata, options)),
  open: (id, options) => withBrowserApi((api) => api.open(id, options)),
  requestTakeover: (id, options) => withBrowserApi((api) => api.requestTakeover(id, options)),
  remove: (id, options) => withBrowserApi((api) => api.remove(id, options)),
  export: (id, options) => browserApi().export(id, options),
  import: (source, options) => withBrowserApi((api) => api.import(source, options)),
};
