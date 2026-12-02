import { DiskfsDriver } from "../diskfs/engine.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { RemovalSlotStates, TombstoneRemovalBackend } from "../ownership/removal.js";
import { TakeoverCoordinator, type CoordinationChannel } from "../ownership/takeover.js";
import type { VolumeLeaseProvider } from "../ownership/volume-coordinator.js";
import type { WorkspaceId, WorkspaceInfo, WorkspaceSession, WorkspacesApi } from "./types.js";
import { createWorkspacesApi, type WorkspaceCatalogStore } from "./workspaces.js";

const STORE = "workspaces";

export interface BrowserWorkspacesOptions {
  /** IndexedDB database holding the workspace catalog. */
  readonly catalogName?: string;
  /** BroadcastChannel name carrying takeover requests between owners. */
  readonly channelName?: string;
}

/**
 * One catalog row per issued workspace. A row starts as a draft while its volume is formatted
 * or imported, and stays behind as the tombstone anchor once removal publishes `slots`.
 */
interface CatalogRow {
  readonly info: WorkspaceInfo;
  readonly state: "draft" | "active";
  readonly slots?: RemovalSlotStates;
}

const lockName = (id: WorkspaceId): string => `waffle-diskfs-lock-${id}`;
const diskName = (id: WorkspaceId): string => `waffle-diskfs-${id}`;
const visible = (row: CatalogRow | undefined): row is CatalogRow =>
  row?.state === "active" && !row.slots;

function settle<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openCatalogDatabase(name: string): Promise<IDBDatabase> {
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(STORE);
  return settle(request);
}

async function deleteDatabase(name: string): Promise<void> {
  await settle(indexedDB.deleteDatabase(name));
}

async function retention(): Promise<WorkspaceInfo["retention"]> {
  const persisted = await globalThis.navigator?.storage?.persisted?.().catch(() => undefined);
  if (persisted === undefined) return "unknown";
  return persisted ? "persistent" : "best-effort";
}

/** Take the workspace's exclusive Web Lock without waiting; the IndexedDB disk uses the same name. */
function tryLockWorkspace(id: WorkspaceId): Promise<() => void> {
  return new Promise((resolve, reject) => {
    navigator.locks
      .request(lockName(id), { mode: "exclusive", ifAvailable: true }, (lock) => {
        if (!lock) return reject(new VfsErrnoError(Errno.EBUSY, `Workspace ${id} is open`));
        return new Promise<void>((release) => resolve(release));
      })
      .catch(reject);
  });
}

async function openDriver(
  id: WorkspaceId,
  options: { readonly create: boolean; readonly readOnly: boolean; readonly wait: boolean },
): Promise<DiskfsDriver> {
  const { IndexedDbExtentDisk } = await import("../diskfs/idb-disk.js");
  const disk = await IndexedDbExtentDisk.open({
    workspaceId: id,
    create: options.create,
    readOnly: options.readOnly,
    onBusy: options.wait ? "wait" : "error",
  });
  try {
    return await DiskfsDriver.open(disk, {
      volumeId: id,
      readOnly: options.readOnly,
      formatIfEmpty: options.create,
    });
  } catch (error) {
    await disk.close();
    throw error;
  }
}

function broadcast(name: string): CoordinationChannel | undefined {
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

/** IndexedDB catalog: `list()` and `inspect()` read only these rows, never a disk or a lock. */
function createCatalog(name: string): WorkspaceCatalogStore & {
  get(id: WorkspaceId): Promise<CatalogRow | undefined>;
  put(row: CatalogRow): Promise<void>;
} {
  let database: Promise<IDBDatabase> | undefined;
  const transact = async <T>(
    mode: IDBTransactionMode,
    body: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> => {
    database ??= openCatalogDatabase(name).catch((error: unknown) => {
      database = undefined;
      throw error;
    });
    const db = await database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode, { durability: "strict" });
      const request = body(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error ?? new VfsErrnoError(Errno.EIO, "Catalog write aborted"));
    });
  };
  const get = (id: WorkspaceId): Promise<CatalogRow | undefined> =>
    transact("readonly", (store) => store.get(id) as IDBRequest<CatalogRow | undefined>);
  const put = async (row: CatalogRow): Promise<void> => {
    await transact("readwrite", (store) => store.put(row, row.info.id));
  };
  const deleteDraftRecord = async (id: WorkspaceId): Promise<void> => {
    await transact("readwrite", (store) => store.delete(id));
    await deleteDatabase(diskName(id));
  };
  const issue = async (workspaceName: string, state: CatalogRow["state"]) => {
    const info: WorkspaceInfo = {
      id: crypto.randomUUID(),
      name: workspaceName,
      backend: "indexeddb",
      format: "waffle-diskfs-v1",
      retention: await retention(),
    };
    await put({ info, state: "draft" });
    try {
      await (await openDriver(info.id, { create: true, readOnly: false, wait: false })).release();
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
    createRecord: (workspaceName) => issue(workspaceName, "active"),
    createDraftRecord: (workspaceName) => issue(workspaceName, "draft"),
    async listRecords() {
      const rows = await transact(
        "readonly",
        (store) => store.getAll() as IDBRequest<CatalogRow[]>,
      );
      return rows.filter(visible).map((row) => row.info);
    },
    async getRecord(id) {
      const row = await get(id);
      return visible(row) ? row.info : undefined;
    },
    publishImportedRecord: (info) => put({ info, state: "active" }),
  };
}

/** Answer takeover requests for an open session by closing it and reporting its last commit. */
function serveTakeover(
  name: string,
  session: WorkspaceSession,
  lastCommit: ReadonlyMap<WorkspaceId, bigint>,
): WorkspaceSession {
  const channel = broadcast(name);
  if (!channel) return session;
  const coordinator = new TakeoverCoordinator(channel);
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= session.close().finally(() => {
      coordinator.close();
      queueMicrotask(() => channel.close());
    }));
  coordinator.registerOwner({
    ownerId: crypto.randomUUID(),
    ownsVolume: (volume) => volume === session.volume,
    drainAndRelease: async () => {
      await close();
      return lastCommit.get(session.volume) ?? 0n;
    },
  });
  return { ...session, close };
}

/**
 * Browser-backed workspaces: an IndexedDB catalog, diskfs volumes on `IndexedDbExtentDisk`
 * under the workspace's exclusive Web Lock, takeover over `BroadcastChannel`, and tombstoned
 * removal that deletes the volume's database while the catalog row keeps the anchor.
 */
export function createBrowserWorkspacesApi(options: BrowserWorkspacesOptions = {}): WorkspacesApi {
  const channelName = options.channelName ?? "waffle-workspaces-v1";
  const catalog = createCatalog(options.catalogName ?? "waffle-workspace-catalog-v1");
  const lastCommit = new Map<WorkspaceId, bigint>();

  const leaseProvider: VolumeLeaseProvider = {
    async acquire(id, { tryOnly, readOnly }) {
      const driver = await openDriver(id, { create: false, readOnly, wait: !tryOnly });
      return {
        volumeId: id,
        driver,
        async syncBeforeRelease() {
          const receipt = await driver.sync(0n);
          const commit = receipt.kind === "durable" ? receipt.commit : 0n;
          lastCommit.set(id, commit);
          return commit;
        },
        releaseLease: () => driver.release(),
      };
    },
  };

  const removalBackend: TombstoneRemovalBackend = {
    async openExclusiveExisting(id) {
      const release = await tryLockWorkspace(id);
      const row = await catalog.get(id).catch((error: unknown) => {
        release();
        throw error;
      });
      if (!row) {
        release();
        throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`);
      }
      let slots = row.slots ?? (["active", "active"] as const);
      return {
        volumeId: id,
        readLifecycleSlots: async () => slots,
        async publishLifecycleSlot(slot, state) {
          const next: RemovalSlotStates = slot === 0 ? [state, slots[1]] : [slots[0], state];
          await catalog.put({ info: row.info, state: row.state, slots: next });
          slots = next;
        },
        listExtentIds: async () => [0],
        removeExtent: () => deleteDatabase(diskName(id)),
        closeRetainingAnchor: async () => release(),
      };
    },
  };

  const coordinationChannel = broadcast(channelName);
  const api = createWorkspacesApi({
    catalog,
    leaseProvider,
    removalBackend,
    ...(coordinationChannel ? { coordinationChannel } : {}),
  });
  return {
    ...api,
    open: async (id, openOptions) =>
      serveTakeover(channelName, await api.open(id, openOptions), lastCommit),
  };
}

let defaultApi: WorkspacesApi | undefined;
const browserApi = (): WorkspacesApi => (defaultApi ??= createBrowserWorkspacesApi());

/** The page's workspaces. Nothing touches IndexedDB, locks or channels until the first call. */
export const workspaces: WorkspacesApi = {
  create: (options) => browserApi().create(options),
  list: () => browserApi().list(),
  inspect: (id) => browserApi().inspect(id),
  open: (id, options) => browserApi().open(id, options),
  requestTakeover: (id, options) => browserApi().requestTakeover(id, options),
  remove: (id, options) => browserApi().remove(id, options),
  export: (id, options) => browserApi().export(id, options),
  import: (source, options) => browserApi().import(source, options),
};
