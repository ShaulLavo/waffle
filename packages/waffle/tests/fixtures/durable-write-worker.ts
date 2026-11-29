import "../../browser/fs-worker.js";
import { IndexedDBStorage } from "../../fs/indexeddb.js";

const key = new URL(location.href).searchParams.get("key");
const control = new BroadcastChannel(`durable-write:${key}`);
const decoder = new TextDecoder();
let fault: { kind: "hold" | "quota"; text: string } | undefined;
let release: (() => void) | undefined;
let quotaGeneration: number | undefined;

control.onmessage = ({ data }) => {
  if (data === "release") {
    release?.();
    return;
  }
  fault = data;
  control.postMessage({ event: "armed" });
};

const persist = IndexedDBStorage.prototype.persist;
const put = IDBObjectStore.prototype.put;
IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
  if (
    quotaGeneration !== undefined &&
    this.name === "metadata" &&
    key === "active" &&
    value === quotaGeneration
  )
    throw new DOMException("injected native checkpoint quota", "QuotaExceededError");
  return put.call(this, value, key);
};

IndexedDBStorage.prototype.persist = async function (batch) {
  const armed = fault;
  if (
    !armed ||
    !Array.from(batch.data.values()).some((bytes) => decoder.decode(bytes) === armed.text)
  )
    return persist.call(this, batch);
  fault = undefined;
  control.postMessage({ event: "captured", generation: batch.generation });
  if (armed.kind === "hold") {
    const gate = Promise.withResolvers<void>();
    release = gate.resolve;
    await gate.promise;
    release = undefined;
    return persist.call(this, batch);
  }
  quotaGeneration = batch.generation;
  try {
    await persist.call(this, batch);
  } finally {
    quotaGeneration = undefined;
  }
};
