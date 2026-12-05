import { afterEach, expect, test } from "bun:test";
import { WORKSPACE_CATALOG_NAME, readCatalogRow } from "../vfs/diskfs/workspace-catalog.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { createBrowserWorkspacesApi } from "../workspaces.js";
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js";

const restores: (() => void)[] = [];

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

interface HookableRequest {
  onsuccess: (() => void) | null;
}

interface HookableStore {
  get(key: unknown): HookableRequest;
}

interface HookableTransaction {
  error: DOMException | null;
  abort(): void;
  objectStore(name: string): HookableStore;
}

/** Abort `tx` once `request` has succeeded, leaving no error on the transaction. */
function abortOnSuccess(tx: HookableTransaction, request: HookableRequest): void {
  request.onsuccess = () => {
    tx.abort();
    Object.defineProperty(tx, "error", { configurable: true, get: () => null, set: () => {} });
  };
}

/** Make every `get` on `tx` abort the transaction once it has succeeded. */
function abortAfterGet(tx: HookableTransaction): void {
  const objectStore = tx.objectStore.bind(tx);
  tx.objectStore = (name) => {
    const store = objectStore(name);
    const get = store.get.bind(store);
    store.get = (key) => {
      const request = get(key);
      abortOnSuccess(tx, request);
      return request;
    };
    return store;
  };
}

test("a catalog read settles on its transaction: an abort after the read succeeded rejects", async () => {
  const storage = installFakeBrowserStorage();
  restores.push(() => storage.restore());
  const workspace = await createBrowserWorkspacesApi().create({ name: "catalogued" });
  expect(await readCatalogRow(workspace.id)).toMatchObject({
    info: { id: workspace.id },
    state: "active",
  });

  const catalog = storage.idb.databases.get(WORKSPACE_CATALOG_NAME)!;
  const transaction = catalog.transaction.bind(catalog);
  catalog.transaction = (name: string) => {
    const tx = transaction(name) as unknown as HookableTransaction;
    abortAfterGet(tx);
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
