import { inspectIdle } from "./idle-claim.js";
import { isWorkspace } from "./idle-database.js";
import { unreadableDatabase } from "./idle-maintenance.js";
import { completed, request } from "./indexeddb-open.js";
import type { WorkspaceRecoveryOptions, WorkspaceRecoveryResult } from "./idle-workspace.js";

export function exportIdleRecovery(
  name: string,
  options: WorkspaceRecoveryOptions,
): Promise<WorkspaceRecoveryResult> {
  return inspectIdle(name, "indexeddb", options, async (inspection) => {
    const database = await inspection.openDatabase();
    if (!database) return "missing";
    try {
      if (!(await isWorkspace(database))) return "missing";
      if (!(await unreadableDatabase(database, inspection.signal))) return "readable";
      inspection.finishInspection();
      await exportRecords(database, options);
      return "exported";
    } finally {
      inspection.closeDatabase(database);
    }
  });
}

async function exportRecords(
  database: IDBDatabase,
  { write, signal }: WorkspaceRecoveryOptions,
): Promise<void> {
  await write({ kind: "database", name: database.name, version: database.version });
  for (const name of Array.from(database.objectStoreNames)) {
    signal?.throwIfAborted();
    const store = database.transaction(name).objectStore(name);
    await write({
      kind: "store",
      name,
      keyPath: store.keyPath,
      autoIncrement: store.autoIncrement,
      indexes: Array.from(store.indexNames, (indexName) => {
        const index = store.index(indexName);
        return {
          name: indexName,
          keyPath: index.keyPath,
          multiEntry: index.multiEntry,
          unique: index.unique,
        };
      }),
    });
    await exportStore(database, name, { write, signal });
  }
  signal?.throwIfAborted();
}

async function exportStore(
  database: IDBDatabase,
  name: string,
  { write, signal }: WorkspaceRecoveryOptions,
): Promise<void> {
  let range: IDBKeyRange | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const tx = database.transaction(name, "readonly");
    const [cursor] = await Promise.all([
      request(tx.objectStore(name).openCursor(range)),
      completed(tx),
    ]);
    if (!cursor) return;
    range = IDBKeyRange.lowerBound(cursor.primaryKey, true);
    await write({ kind: "record", store: name, key: cursor.primaryKey, value: cursor.value });
  }
}
