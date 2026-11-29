import {
  MemoryBackend,
  type FilesystemBackend,
  type MemoryBackendSharedRoot,
} from "../fs/backend.js";
import type { MemoryBudget } from "../fs/shared/memory-budget.js";
import { PersistentBackend } from "../fs/persistent.js";
import { IndexedDBStorage } from "../fs/indexeddb.js";
import { OpfsStorage } from "../fs/opfs.js";
import type { StorageBackend } from "../fs/storage.js";
import type { RuntimeStartupObserver } from "../fs/startup.js";
import { resolveVfs, requireVfsCapabilities, type VfsWhenBusy } from "../fs/vfs.js";

export interface FilesystemBackendOptions {
  readonly mode?: "fast" | "safe" | "memory";
  readonly whenBusy?: VfsWhenBusy;
  readonly name?: string;
  readonly implementation?: "indexeddb" | "opfs-memory" | "memory";
  readonly startupRoot?: MemoryBudget;
  readonly connect?: MemoryBackendSharedRoot;
  readonly machineId?: string;
}
export interface FilesystemBackendLifecycle {
  readonly retainOpeningDebt?: (debt: Promise<void>) => void;
  readonly onStartupStage?: RuntimeStartupObserver;
  readonly signal?: AbortSignal;
  readonly onWaiting?: () => void;
  readonly onState?: (status: "waiting" | "ready") => void;
  readonly onOwnershipLost: () => void;
  readonly onFatalError?: (error: unknown, released: boolean) => void;
  readonly retainStorage: (storage: StorageBackend) => void;
}
/** The caller owns failed-open cleanup, including any failed native close. */
export async function openFilesystemBackend(
  options: FilesystemBackendOptions,
  lifecycle: FilesystemBackendLifecycle,
): Promise<FilesystemBackend> {
  const { descriptor, whenBusy } = resolveVfs(options, options.implementation);
  requireVfsCapabilities(descriptor.implementation, whenBusy);
  if (descriptor.implementation === "memory")
    return new MemoryBackend(
      undefined,
      undefined,
      options.startupRoot,
      undefined,
      options.connect,
      options.machineId,
    );
  if (whenBusy === "attach") {
    const { MultiTabBackend } = await import("../fs/multitab-backend.js");
    return MultiTabBackend.open({
      implementation: descriptor.implementation,
      name: options.name ?? "waffle-workspace",
      startupRoot: options.startupRoot,
      sharedRoot: options.connect,
      machineId: options.machineId,
      onStartupStage: lifecycle.onStartupStage,
      signal: lifecycle.signal,
      onWaiting: lifecycle.onWaiting,
      onState: lifecycle.onState,
      onOwnershipLost: lifecycle.onOwnershipLost,
      onFatalError: lifecycle.onFatalError,
    });
  }
  let backend: PersistentBackend | undefined = undefined;
  let ownershipLost = false;
  const storage =
    descriptor.implementation === "opfs-memory"
      ? await OpfsStorage.open(options.name ?? "waffle-workspace", lifecycle)
      : await IndexedDBStorage.open(options.name ?? "waffle-workspace", {
          ...lifecycle,
          whenBusy,
          onOwnershipLost() {
            ownershipLost = true;
            backend?.dispose();
            lifecycle.onOwnershipLost();
          },
        });
  lifecycle.retainStorage(storage);
  backend = await PersistentBackend.open(storage, {
    startupRoot: options.startupRoot,
    sharedRoot: options.connect,
    machineId: options.machineId,
  });
  if (ownershipLost) {
    backend.dispose();
    throw new Error("Filesystem ownership was lost during recovery");
  }
  return backend;
}
