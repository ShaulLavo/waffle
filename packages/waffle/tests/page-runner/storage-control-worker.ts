import { storageTests } from "../../testing/storage-browser.js";
import type { StorageEntry } from "../../testing/storage-allocation.js";
async function openDatabase(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
}
self.onmessage = async (event: MessageEvent<{ name: string }>) => {
  const name = event.data.name;
  if (typeof name !== "string") return;
  const hooks = {
    name: () => name,
    async allocate(entry: StorageEntry) {
      globalThis.postMessage({ allocation: entry });
      await new Promise<void>((resolve) =>
        globalThis.addEventListener("message", () => resolve(), { once: true }),
      );
      if (!entry.name.endsWith("-1")) return;
      await openDatabase(entry.name);
      globalThis.postMessage({ interrupted: entry.name });
      await new Promise(() => {});
    },
  };
  const fixture = storageTests("/fs-worker.js", hooks).find(
    (test) => test.label === "IndexedDB independent workspaces never observe each other's files",
  );
  if (!fixture) throw new Error("Missing actual two-workspace factory case");
  await fixture.run();
};
