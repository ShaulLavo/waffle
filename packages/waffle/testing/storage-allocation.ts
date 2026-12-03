/** Optional runner bookkeeping. The acknowledgement must precede every storage open. */
export type StorageEntry =
  | { kind: "indexeddb"; name: string }
  | { kind: "opfs-directory"; name: string }
  | ServiceWorkerEntry;
export interface ServiceWorkerEntry {
  readonly kind: "service-worker";
  readonly name: string;
  readonly clientURL: string;
  readonly scriptURL: string;
}
export interface StorageAllocationHooks {
  name(): string;
  allocate(entry: StorageEntry): Promise<void>;
}
/** A cleanup fault must not erase the storage assertion that caused cleanup. */
export async function withStorageCleanup(
  run: () => Promise<void>,
  cleanup: () => Promise<void>,
): Promise<void> {
  let primary: { error: unknown } | undefined;
  let cleanupFailure: { error: unknown } | undefined;
  try {
    await run();
  } catch (error) {
    primary = { error };
  } finally {
    try {
      await cleanup();
    } catch (error) {
      cleanupFailure = { error };
    }
  }
  if (primary && cleanupFailure)
    throw new AggregateError(
      [primary.error, cleanupFailure.error],
      "Storage case and fixture cleanup failed",
    );
  if (primary) throw primary.error;
  if (cleanupFailure) throw cleanupFailure.error;
}

/** OPFS keeps each diskfs volume in `waffle-disks/<workspace>` (`vfs/diskfs/opfs-io-worker.ts`). */
const OPFS_DISKS_DIR = "waffle-disks";

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

async function childDirectory(
  parent: FileSystemDirectoryHandle,
  name: string,
): Promise<FileSystemDirectoryHandle | undefined> {
  try {
    return await parent.getDirectoryHandle(name);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function removeIfPresent(parent: FileSystemDirectoryHandle, name: string): Promise<void> {
  try {
    await parent.removeEntry(name, { recursive: true });
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/** The diskfs volume directory an `opfs-directory` entry names, or undefined when absent. */
export async function opfsVolumeDirectory(
  name: string,
): Promise<FileSystemDirectoryHandle | undefined> {
  const disks = await childDirectory(await navigator.storage.getDirectory(), OPFS_DISKS_DIR);
  return disks && childDirectory(disks, name);
}

/** Delete what an `opfs-directory` entry owns, `<name>` and its diskfs volume, and verify both are gone. */
export async function removeOpfsDirectoryEntry(name: string): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await removeIfPresent(root, name);
  const disks = await childDirectory(root, OPFS_DISKS_DIR);
  if (disks) await removeIfPresent(disks, name);
  if (await childDirectory(root, name)) throw new Error(`OPFS directory remains: ${name}`);
  if (await opfsVolumeDirectory(name))
    throw new Error(`OPFS volume remains: ${OPFS_DISKS_DIR}/${name}`);
}
