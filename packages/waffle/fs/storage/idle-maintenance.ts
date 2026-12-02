import { IndexedDBStorage } from "../indexeddb.js";
import { VfsError } from "../vfs.js";
import { isWorkspace } from "./idle-database.js";
import { deleteNative, inspectAndDelete } from "./idle-claim.js";
import type {
  DeleteUnreadableOptions,
  DeleteUnreadableResult,
  DeleteWorkspaceOptions,
  DeleteWorkspaceResult,
} from "./idle-workspace.js";

type DeleteOptions = DeleteWorkspaceOptions & DeleteUnreadableOptions;

function isUnreadable(error: unknown): error is VfsError {
  return error instanceof VfsError && error.code === "INVALID_VFS_FORMAT";
}

/** With a caller-owned database connection, validates without changing the durable records. */
export async function unreadableDatabase(
  database: IDBDatabase,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const { storage } = IndexedDBStorage.readOnlyConnection(database, async () => {});
    await storage.load(signal);
    return false;
  } catch (error) {
    if (isUnreadable(error)) return true;
    throw error;
  }
}

export function deleteIdle(
  name: string,
  options: DeleteOptions & { readonly unreadableOnly?: false },
): Promise<DeleteWorkspaceResult>;
export function deleteIdle(
  name: string,
  options: DeleteOptions & { readonly unreadableOnly: true },
): Promise<DeleteUnreadableResult>;
export function deleteIdle(
  name: string,
  options: DeleteOptions & { readonly unreadableOnly?: boolean },
): Promise<DeleteUnreadableResult> {
  const scope = options.scope ?? "indexeddb";
  return inspectAndDelete(
    name,
    scope,
    { ...options, busyOnBlock: Boolean(options.unreadableOnly) && scope === "indexeddb" },
    async (inspection, blocked) => {
      const database = await inspection.openDatabase();
      let indexeddb = false;
      try {
        indexeddb = database !== undefined && (await isWorkspace(database));
        if (options.unreadableOnly) {
          if (!database || !indexeddb) return "missing";
          if (!(await unreadableDatabase(database, inspection.signal))) return "readable";
        }
      } finally {
        inspection.closeDatabase(database);
      }
      const removeOpfs = await inspection.opfs?.inspect();
      if (!indexeddb && !removeOpfs) return "missing";
      inspection.finishInspection();
      await options.beforeDelete?.();
      options.signal?.throwIfAborted();
      inspection.assertOwned();
      const opfs = await removeOpfs?.();
      const deleted = indexeddb ? await deleteNative(name, blocked) : "missing";
      return deleted === "deleted" || opfs === "deleted" ? "deleted" : "missing";
    },
  );
}
