import { afterEach, expect, test } from "bun:test";
import { WORKSPACE_CATALOG_NAME, readCatalogRow } from "../vfs/diskfs/workspace-catalog.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { createBrowserWorkspacesApi } from "../workspaces.js";
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js";

const restores: (() => void)[] = [];

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

interface HookableTransaction {
  error: DOMException | null;
  abort(): void;
  objectStore(name: string): { get(key: unknown): { onsuccess: (() => void) | null } };
}

test("a catalog read settles on its transaction: an abort after the read succeeded rejects", async () => {
  const storage = installFakeBrowserStorage();
  restores.push(() => storage.restore());
  const workspace = await createBrowserWorkspacesApi().create({ name: "catalogued" });
  expect(await readCatalogRow(workspace.id)).toMatchObject({
    info: { id: workspace.id },
    state: "active",
  });

  // Abort the next catalog transaction once its read has succeeded, with no error recorded.
  const catalog = storage.idb.databases.get(WORKSPACE_CATALOG_NAME)!;
  const transaction = catalog.transaction.bind(catalog);
  catalog.transaction = (name: string) => {
    const tx = transaction(name) as unknown as HookableTransaction;
    const objectStore = tx.objectStore.bind(tx);
    tx.objectStore = (store) => {
      const opened = objectStore(store);
      const get = opened.get.bind(opened);
      opened.get = (key) => {
        const request = get(key);
        request.onsuccess = () => {
          tx.abort();
          Object.defineProperty(tx, "error", {
            configurable: true,
            get: () => null,
            set: () => {},
          });
        };
        return request;
      };
      return opened;
    };
    return tx as never;
  };

  const failure = await readCatalogRow(workspace.id).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(VfsErrnoError);
  expect((failure as VfsErrnoError).errno).toBe(Errno.EIO);
  expect((failure as Error).message).toContain("AbortError");
});
