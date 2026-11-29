import type { StorageLockManager } from "../../fs/storage-maintenance.js";
import { INDEXEDDB_FORMAT, STAGED_FORMAT } from "../../fs/vfs-format.js";

interface Delivery<T> {
  result: T;
  onsuccess?: () => void;
}
function delivered<T>(result: T): Delivery<T> {
  const request: Delivery<T> = { result };
  queueMicrotask(() => request.onsuccess?.());
  return request;
}
function transactionDelivery() {
  const transaction: { oncomplete?: () => void; objectStore: () => typeof store } = {
    objectStore: () => store,
  };
  const store = {
    get: () => delivered(1),
    put: () => queueMicrotask(() => transaction.oncomplete?.()),
  };
  return transaction;
}

/** Only the native API delivery is modeled; storage, recovery and leases execute normally. */
export function indexeddbCallerDelivery(
  options: {
    queryFailure?: { value: unknown };
    recoveryFailure?: { value: unknown };
  } = {},
) {
  const events: string[] = [];
  const loss = Promise.withResolvers<never>();
  void loss.promise.catch(() => {});
  const querySeen = Promise.withResolvers<void>();
  let queries = 0;
  let transactions = 0;
  const transaction = transactionDelivery();
  let openName = "";
  const database: {
    version: number;
    objectStoreNames: { length: number; contains: (name: string) => boolean };
    onversionchange?: () => void;
    transaction: (stores: string | string[], mode?: IDBTransactionMode) => unknown;
    close: () => void;
  } = {
    version: 2,
    objectStoreNames: {
      length: 3,
      contains: (name) => ["metadata", "journal", "data"].includes(name),
    },
    transaction(stores, mode) {
      if (mode === "readonly" && stores === "metadata") {
        const formatTx: {
          oncomplete?: () => void;
          onabort?: () => void;
          abort: () => void;
          objectStore: () => { get: () => Delivery<unknown> };
        } = {
          abort() {},
          objectStore: () => ({
            get() {
              const req = delivered<unknown>(
                openName === "recovery" ? STAGED_FORMAT : INDEXEDDB_FORMAT,
              );
              queueMicrotask(() => formatTx.oncomplete?.());
              return req;
            },
          }),
        };
        return formatTx;
      }
      if (transactions++ > 0 && options.recoveryFailure) throw options.recoveryFailure.value;
      return transaction;
    },
    close: () => {
      events.push("database-close");
    },
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: {
      open(name: string) {
        openName = name;
        return delivered(database);
      },
    },
  });
  const locks: StorageLockManager = {
    async query() {
      events.push("query");
      queries++;
      querySeen.resolve();
      if (options.queryFailure) throw options.queryFailure.value;
      return undefined;
    },
    request(name, _options, callback) {
      const coordination = name.includes("maintenance") || name.includes("indexeddb-arb");
      const result = Promise.resolve()
        .then(() => callback({}))
        .then((value) => {
          events.push(coordination ? "maintenance-request-done" : "writer-request-done");
          return value;
        });
      return coordination ? result : Promise.race([result, loss.promise]);
    },
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } });
  return {
    locks,
    database,
    events,
    loss,
    querySeen,
    get queries() {
      return queries;
    },
    restore() {
      if (original) Object.defineProperty(globalThis, "indexedDB", original);
      else Reflect.deleteProperty(globalThis, "indexedDB");
      if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
    },
  };
}
