import {
  installFilesystemWorker,
  MemoryBackend,
  PersistentBackend,
  IndexedDBStorage,
  OpfsStorage,
} from "../fs/index.js";
import type { StorageBackend } from "../fs/storage.js";
class VolatileStorage implements StorageBackend {
  private data = new Map<string, Uint8Array>();
  load() { return Promise.resolve(undefined); }
  read(key: string) {
    const value = this.data.get(key);
    return Promise.resolve(value ? new Uint8Array(value) : new Uint8Array());
  }
  persist(batch: Parameters<StorageBackend["persist"]>[0]) {
    for (const [key, value] of batch.data) this.data.set(key, new Uint8Array(value));
    return Promise.resolve();
  }
  flush(_keys?: readonly string[]) { return Promise.resolve(); }
  close() { return Promise.resolve(); }
  resources() { return { volatileStorage: 1 }; }
}
installFilesystemWorker(self, async (options, onStartupStage, signal, onWaiting) => {
  if (options.persistence === false || options.storage === "memory")
    return PersistentBackend.open(new VolatileStorage());
  let backend: PersistentBackend | undefined;
  let ownershipLost = false;
  if (options.storage === "opfs" && options.whenBusy === "takeover")
    throw new TypeError('OPFS storage only supports whenBusy: "wait"');
  const storage =
    options.storage === "opfs"
      ? await OpfsStorage.open(options.name ?? "waffle-workspace", {
          onStartupStage,
          signal,
          onWaiting,
        })
      : await IndexedDBStorage.open(options.name ?? "waffle-workspace", {
          onStartupStage,
          signal,
          onWaiting,
          whenBusy: options.whenBusy,
          onOwnershipLost() {
            ownershipLost = true;
            backend?.dispose();
            self.postMessage({ type: "filesystem-ownership-lost" });
            // The page owns worker termination. During startup disposal it retains this
            // worker until recovery settles and the acquired backend has acknowledged cleanup.
          },
        });
  try {
    backend = await PersistentBackend.open(storage);
    // Recovery can finish after ownership loss, before the page handles its message.
    // Never publish that late backend or connect the queued guest requests to it.
    if (ownershipLost) {
      backend.dispose();
      throw new Error("Filesystem ownership was lost during recovery");
    }
    return backend;
  } catch (error) {
    await storage.close();
    throw error;
  }
});
