import { INDEXEDDB_FORMAT } from "../vfs-format.js";
import { attemptCleanup, throwCleanupFailures } from "./cleanup.js";
import { request } from "./indexeddb-open.js";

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
  const format = await request(
    database.transaction("metadata").objectStore("metadata").get("format"),
  );
  if (
    format === INDEXEDDB_FORMAT ||
    (typeof format === "string" && format.startsWith("waffle-indexeddb-"))
  )
    return true;
  if ((database.version !== 1 && database.version !== 2) || database.objectStoreNames.length !== 3)
    return false;
  if (!["journal", "data"].every((name) => database.objectStoreNames.contains(name))) return false;
  const metadata = database.transaction("metadata").objectStore("metadata");
  const [epoch, keys] = await Promise.all([
    request(metadata.get("epoch")),
    request(metadata.getAllKeys(undefined, 8)),
  ]);
  return (
    typeof epoch === "number" &&
    Number.isSafeInteger(epoch) &&
    epoch > 0 &&
    keys.some((key) => key === 0 || key === 1) &&
    keys.every(
      (key) =>
        key === 0 ||
        key === 1 ||
        key === "epoch" ||
        key === "lastExclusiveEpoch" ||
        key === "active" ||
        key === "identity" ||
        key === "format",
    )
  );
}

async function discoverName(name: string): Promise<string | undefined> {
  const inspected = Promise.withResolvers<string | undefined>();
  const timer = setTimeout(() => inspected.resolve(undefined), DISCOVERY_OPEN_TIMEOUT_MS);
  void identifyName(name).then(inspected.resolve, inspected.reject);
  try {
    return await inspected.promise;
  } finally {
    clearTimeout(timer);
  }
}

async function identifyName(name: string): Promise<string | undefined> {
  const database = await existingDatabase(name);
  if (!database) return;
  const failures: unknown[] = [];
  try {
    if (await isWorkspace(database)) return name;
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
