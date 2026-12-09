import { IdbTxMode } from "../vfs/diskfs/workspace-database.js";

/** One raw record of an IndexedDB diskfs volume's `disk` store. */
export type DiskRecord = readonly [key: IDBValidKey, value: unknown];

/**
 * Store `puts` (an `undefined` value included) and remove `deletes` in one readwrite
 * transaction on the volume's `disk` store, created before this returns.
 */
export function applyDiskRecords(
  db: IDBDatabase,
  puts: readonly DiskRecord[],
  deletes: readonly IDBValidKey[] = [],
): Promise<void> {
  const tx = db.transaction("disk", IdbTxMode.READWRITE);
  const store = tx.objectStore("disk");
  for (const [key, value] of puts) store.put(value, key);
  for (const key of deletes) store.delete(key);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}
