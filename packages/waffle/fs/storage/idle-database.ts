import { decodeSnapshotWithFormat } from "../storage.js";
import {
  INDEXEDDB_FORMAT,
  INDEXEDDB_WORKSPACE_OWNER,
  INDEXEDDB_WORKSPACE_OWNER_KEY,
  LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT,
  LEGACY_INDEXEDDB_V1_FORMAT,
  LEGACY_STAGED_FORMAT,
  STAGED_FORMAT,
} from "../vfs-format.js";
import { attemptCleanup, throwCleanupFailures } from "./cleanup.js";
import { hasExpectedStores, INDEXEDDB_SCHEMA_VERSION, request } from "./indexeddb-open.js";
import {
  LEGACY_NAMESPACE_METADATA_POLICY,
  RAW_BYTES_NAMESPACE_METADATA_POLICY,
} from "./namespace-budget.js";

const DISCOVERY_OPEN_TIMEOUT_MS = 1000;

/** An aborted upgrade rolls back the creation if the name disappeared after enumeration. */
export function existingDatabase(name: string): Promise<IDBDatabase | undefined> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(name);
    let missing = false;
    opening.onupgradeneeded = () => {
      missing = true;
      opening.transaction?.abort();
    };
    opening.onerror = () => {
      if (missing) resolve(undefined);
      else reject(opening.error);
    };
    opening.onsuccess = () => {
      const database = opening.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
  });
}

export async function isWorkspace(database: IDBDatabase): Promise<boolean> {
  if (!database.objectStoreNames.contains("metadata")) return false;
  const metadata = database.transaction("metadata").objectStore("metadata");
  const [owner, format] = await Promise.all([
    request<unknown>(metadata.get(INDEXEDDB_WORKSPACE_OWNER_KEY)),
    request<unknown>(metadata.get("format")),
  ]);
  if (format === STAGED_FORMAT || format === LEGACY_STAGED_FORMAT) return false;
  if (
    owner === INDEXEDDB_WORKSPACE_OWNER ||
    format === INDEXEDDB_FORMAT ||
    format === LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT ||
    format === LEGACY_INDEXEDDB_V1_FORMAT
  )
    return true;
  if (database.version !== 1 && database.version !== INDEXEDDB_SCHEMA_VERSION) return false;
  if (!hasExpectedStores(database)) return false;
  return hasWorkspaceSnapshot(database.transaction("metadata").objectStore("metadata"));
}

async function hasWorkspaceSnapshot(metadata: IDBObjectStore): Promise<boolean> {
  const snapshots = await Promise.all([
    request<unknown>(metadata.get(0)),
    request<unknown>(metadata.get(1)),
  ]);
  const bounds = {
    maxJsonBytes: RAW_BYTES_NAMESPACE_METADATA_POLICY.recoveryRecordBytes,
    legacyMaxJsonBytes: LEGACY_NAMESPACE_METADATA_POLICY.recoveryRecordBytes,
  };
  for (const snapshot of snapshots) {
    if (await decodeSnapshotWithFormat(snapshot, bounds)) return true;
  }
  return false;
}

async function discoverName(name: string): Promise<string | undefined> {
  const inspected = Promise.withResolvers<string | undefined>();
  let opening = true;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // A native delete can hold up even an unversioned open. Keep its name as a discovery hint.
    inspected.resolve(opening ? name : undefined);
  }, DISCOVERY_OPEN_TIMEOUT_MS);
  const inspect = async () => {
    const database = await existingDatabase(name);
    opening = false;
    if (!database) return;
    return identifyName(database, timedOut);
  };
  void inspect().then(inspected.resolve, inspected.reject);
  try {
    return await inspected.promise;
  } finally {
    clearTimeout(timer);
  }
}

async function identifyName(database: IDBDatabase, timedOut: boolean): Promise<string | undefined> {
  const failures: unknown[] = [];
  try {
    if (!timedOut && (await isWorkspace(database))) return database.name;
  } catch (error) {
    failures.push(error);
  } finally {
    await attemptCleanup(failures, () => database.close());
    throwCleanupFailures(failures, "Workspace discovery failed");
  }
}

export async function discoverNames(): Promise<string[]> {
  const databases = await indexedDB.databases();
  const names = await Promise.all(databases.map(({ name }) => name && discoverName(name)));
  return names.filter((name): name is string => Boolean(name));
}
