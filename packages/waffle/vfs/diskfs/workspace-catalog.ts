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
 * Whether the origin has a catalog, by listing databases rather than opening one, so a mount in
 * an origin that never made a catalog touches no database but its own volume.
 */
async function catalogListed(): Promise<boolean> {
  if (typeof indexedDB.databases !== "function") return true;
  const listed = await indexedDB.databases();
  return listed.some((entry) => entry.name === WORKSPACE_CATALOG_NAME);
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

/** `id`'s catalog row, or undefined where the origin has no catalog or the catalog no row. */
export async function readCatalogRow(id: WorkspaceId): Promise<CatalogRow | undefined> {
  if (typeof indexedDB === "undefined" || !(await catalogListed())) return undefined;
  const db = await openExistingCatalog();
  if (!db) return undefined;
  try {
    return await readRow(db, id);
  } finally {
    db.close();
  }
}
