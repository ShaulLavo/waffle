import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js";
import { removalPending, type RemovalSlotStates } from "../ownership/removal.js";
import type { WorkspaceId, WorkspaceInfo } from "../public/types.js";
import { IdbTxMode } from "./workspace-database.js";

/** The origin's one workspace catalog: an IndexedDB database of one row per issued workspace. */
export const WORKSPACE_CATALOG_NAME = "waffle-workspace-catalog-v1";
export const WORKSPACE_CATALOG_STORE = "workspaces";

/**
 * A row's workspace as stored. A row written before workspaces carried metadata has neither
 * metadata field; it reads as a fresh workspace's, `{}` at version 1.
 */
type StoredWorkspaceInfo = Omit<WorkspaceInfo, "metadata" | "metadataVersion"> &
  Partial<Pick<WorkspaceInfo, "metadata" | "metadataVersion">>;

/**
 * One catalog row per issued workspace. A row starts as a draft while its volume is formatted
 * or imported, and stays behind as the tombstone anchor once removal publishes `slots`.
 */
export interface CatalogRow {
  readonly info: StoredWorkspaceInfo;
  readonly state: "draft" | "active";
  readonly slots?: RemovalSlotStates;
}

/** `row`'s workspace with any absent metadata field at its initial value. */
export const rowInfo = ({ info }: CatalogRow): WorkspaceInfo => ({
  ...info,
  metadata: info.metadata ?? {},
  metadataVersion: info.metadataVersion ?? 1,
});

/** A row `list`, `open` and mounts may use: published and never removed. */
export const isVisibleRow = (row: CatalogRow | undefined): row is CatalogRow =>
  row?.state === "active" && !row.slots;

/** A row whose removal started, then stopped before both slots read DELETED. */
export const isPendingRemoval = (row: CatalogRow): boolean =>
  row.slots !== undefined && removalPending(row.slots);

/**
 * Whether the origin may have a catalog, by listing databases rather than opening one, so a named
 * root in an origin that never made a catalog touches no database but its own volume. The listing
 * only saves an open: where it is missing or fails, the catalog may exist and is opened.
 */
async function catalogMayExist(): Promise<boolean> {
  if (typeof indexedDB.databases !== "function") return true;
  const listed = await indexedDB.databases().catch(() => undefined);
  return !listed || listed.some((entry) => entry.name === WORKSPACE_CATALOG_NAME);
}

const STORAGE_ERRNO: ReadonlyMap<string, ErrnoCode> = new Map([
  ["QuotaExceededError", Errno.ENOSPC],
  ["SecurityError", Errno.EACCES],
]);

/**
 * A catalog storage failure as an errno: `ENOSPC` when storage is full, `EACCES` where the
 * browser denies it, else `EIO`. An errno the catalog raised itself passes through.
 */
export function catalogFailure(error: unknown): VfsErrnoError {
  if (error instanceof VfsErrnoError) return error;
  const errno = error instanceof DOMException ? STORAGE_ERRNO.get(error.name) : undefined;
  return new VfsErrnoError(
    errno ?? Errno.EIO,
    `Workspace catalog storage failed: ${String(error)}`,
  );
}

/** Open the catalog only if it exists: a reader never creates it. */
function openExistingCatalog(): Promise<IDBDatabase | undefined> {
  return new Promise((resolve, reject) => {
    let missing = false;
    const request = indexedDB.open(WORKSPACE_CATALOG_NAME);
    request.onupgradeneeded = () => {
      missing = true;
      request.transaction?.abort();
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      if (missing) {
        resolve(undefined);
        return;
      }
      reject(request.error);
    };
  });
}

function readRow(db: IDBDatabase, id: WorkspaceId): Promise<CatalogRow | undefined> {
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(WORKSPACE_CATALOG_STORE)) {
      resolve(undefined);
      return;
    }
    // Settle on the transaction's end, not the request's: the kernel's reply that lets its owner
    // stop it waits only for storage replies already observed (see main-thread-grace.ts).
    const tx = db.transaction(WORKSPACE_CATALOG_STORE, IdbTxMode.READONLY);
    const request = tx.objectStore(WORKSPACE_CATALOG_STORE).get(id);
    tx.oncomplete = () => resolve(request.result as CatalogRow | undefined);
    tx.onabort = () =>
      reject(tx.error ?? request.error ?? new DOMException("Catalog read aborted", "AbortError"));
  });
}

async function readExistingRow(id: WorkspaceId): Promise<CatalogRow | undefined> {
  const db = await openExistingCatalog();
  if (!db) return undefined;
  try {
    return await readRow(db, id);
  } finally {
    db.close();
  }
}

/**
 * `id`'s catalog row, or undefined where the origin has no catalog or the catalog no row. With
 * `listFirst`, an origin whose database listing lacks the catalog is not opened at all. A storage
 * failure rejects with `EACCES` or `EIO`, never `ENOENT`.
 */
export async function readCatalogRow(
  id: WorkspaceId,
  options: { readonly listFirst?: boolean } = {},
): Promise<CatalogRow | undefined> {
  if (typeof indexedDB === "undefined") return undefined;
  try {
    if (options.listFirst && !(await catalogMayExist())) return undefined;
    return await readExistingRow(id);
  } catch (error) {
    throw catalogFailure(error);
  }
}
