import { Errno, VfsErrnoError } from "../errno.js";
import type { RemovalSlotStates } from "../ownership/removal.js";
import type { WorkspaceId, WorkspaceInfo } from "../public/types.js";

/** The origin's one workspace catalog: an IndexedDB database of one row per issued workspace. */
export const WORKSPACE_CATALOG_NAME = "waffle-workspace-catalog-v1";
export const WORKSPACE_CATALOG_STORE = "workspaces";

/**
 * One catalog row per issued workspace. A row starts as a draft while its volume is formatted
 * or imported, and stays behind as the tombstone anchor once removal publishes `slots`.
 */
export interface CatalogRow {
  readonly info: WorkspaceInfo;
  readonly state: "draft" | "active";
  readonly slots?: RemovalSlotStates;
}

/** A row `list`, `open` and mounts may use: published and never removed. */
export const isVisibleRow = (row: CatalogRow | undefined): row is CatalogRow =>
  row?.state === "active" && !row.slots;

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

/** A storage failure as an errno: `EACCES` where the browser denies storage, else `EIO`. */
function catalogFailure(error: unknown): VfsErrnoError {
  if (error instanceof VfsErrnoError) return error;
  const denied = error instanceof DOMException && error.name === "SecurityError";
  return new VfsErrnoError(
    denied ? Errno.EACCES : Errno.EIO,
    `Reading the workspace catalog failed: ${String(error)}`,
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
    const tx = db.transaction(WORKSPACE_CATALOG_STORE, "readonly");
    const request = tx.objectStore(WORKSPACE_CATALOG_STORE).get(id);
    request.onsuccess = () => resolve(request.result as CatalogRow | undefined);
    request.onerror = () => reject(request.error);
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
