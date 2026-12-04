import { createRuntime, type Runtime } from "@waffle-os/runtime";
import { cleanupStorage, startPage } from "@waffle-os/runtime/testing/page-runner/page";
import { record } from "../../testing/page-runner/protocol.js";

declare const HOST_STORAGE_CONTROL: string;
type Request = { mode: string };
type StorageControl = {
  returned: boolean;
  constructors: number;
  workers: number;
  returnedAt: number;
  sentinelsChecked: number;
  opens: string[];
  allocationSeen: boolean;
  ackReceived: boolean;
  attempts: number;
  operation: string;
  releaseAllocation(): void;
  releaseTask?: () => void;
  seedSentinels(): Promise<void>;
  exercise(name: string): Promise<void>;
  snapshot(): Promise<unknown>;
};
declare global {
  interface Window {
    __storageControl: StorageControl;
  }
}
const config = window.__suiteConfiguration;
const foreign = `host-storage-${config.run}-foreign`;
const sentinels = [foreign, "waffle-diskfs-waffle-workspace"];
const allocationRelease = Promise.withResolvers<void>();
const lateAllocationSettled = Promise.withResolvers<string>();
let taskEnds = 0;
let runtime: Runtime | undefined;
const channelName = `host-storage-${config.run}`;
const channel = new BroadcastChannel(channelName);
const state: StorageControl = {
  returned: false,
  constructors: 0,
  workers: 0,
  returnedAt: Infinity,
  sentinelsChecked: 0,
  opens: [],
  allocationSeen: false,
  ackReceived: false,
  attempts: 0,
  operation: "",
  releaseAllocation: allocationRelease.resolve,
  seedSentinels,
  exercise,
  snapshot,
};
window.__storageControl = state;
channel.onmessage = (event: MessageEvent<unknown>) => {
  if (!record(event.data) || typeof event.data.name !== "string") return;
  state.opens.push(event.data.name);
  if (!state.returned || typeof event.data.at !== "number" || event.data.at < state.returnedAt)
    throw new Error("WORKER_OPEN_BEFORE_VALID_RETURN");
};
const NativeWorker = Worker;
class ObservedWorker extends NativeWorker {
  constructor(url: string | URL, options?: WorkerOptions) {
    state.workers++;
    super(url, options);
  }
}
globalThis.Worker = ObservedWorker;
async function snapshot(): Promise<unknown> {
  if (config.role === "case") await checkSentinels();
  return {
    role: config.role,
    returned: state.returned,
    constructors: state.constructors,
    workers: state.workers,
    opens: state.opens,
    attempts: state.attempts,
    taskEnds,
    sentinelsChecked: state.sentinelsChecked,
    reporter: window.__pageRunner,
  };
}
function database(name: string, seed = false): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onupgradeneeded = seed
      ? () => void request.result.createObjectStore("sentinel").put(`content:${name}`, "key")
      : () => request.transaction?.abort();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
function readSentinel(db: IDBDatabase, name: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction("sentinel", "readonly");
    const request = tx.objectStore("sentinel").get("key");
    tx.oncomplete = () => {
      if (request.result !== `content:${name}`) reject(new Error("SENTINEL_CHANGED"));
      else resolve();
    };
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
async function readAndCloseSentinel(name: string): Promise<void> {
  const db = await database(name);
  try {
    await readSentinel(db, name);
  } finally {
    db.close();
  }
}
async function checkSentinels(): Promise<void> {
  await Promise.all(sentinels.map(readAndCloseSentinel));
  state.sentinelsChecked = sentinels.length;
}
async function seedDatabase(name: string): Promise<void> {
  const db = await database(name, true);
  db.close();
}
async function seedSentinels(): Promise<void> {
  await Promise.all(sentinels.map(seedDatabase));
}
async function exercise(name: string): Promise<void> {
  if (!state.returned || !state.ackReceived) throw new Error("CONSTRUCTOR_BEFORE_VALID_RETURN");
  state.constructors++;
  runtime = createRuntime({
    workers: { fs: `/storage-worker.js?channel=${encodeURIComponent(channelName)}` },
    filesystem: { storage: "indexeddb", name: name.slice("waffle-diskfs-".length) },
  });
  try {
    await runtime.filesystem.writeFile(
      "/owned-value",
      new TextEncoder().encode("actual IndexedDB value"),
    );
    const bytes = await runtime.filesystem.readFile("/owned-value");
    if (!bytes || new TextDecoder().decode(bytes) !== "actual IndexedDB value")
      throw new Error("INDEXEDDB_READ_MISMATCH");
  } finally {
    await runtime.dispose();
    runtime = undefined;
  }
}
const post = globalThis.fetch.bind(globalThis);
Reflect.set(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
  const body = String(init?.body);
  const taskEnd = body.includes('"kind":"task-end"');
  if (taskEnd) taskEnds++;
  const response = await post(input, init);
  if (HOST_STORAGE_CONTROL === "late" && taskEnd && response.ok && state.ackReceived) {
    const message: unknown = JSON.parse(body);
    if (record(message) && message.operation === state.operation && message.status === "pass")
      lateAllocationSettled.resolve(state.operation);
  }
  if (!body.includes('"kind":"allocation"')) return response;
  state.allocationSeen = true;
  state.attempts++;
  if (["delayed", "slot", "late"].includes(HOST_STORAGE_CONTROL) && state.attempts === 1)
    await allocationRelease.promise;
  if (HOST_STORAGE_CONTROL === "recovered" && state.attempts === 1) throw new Error("LOST_ACK");
  if (HOST_STORAGE_CONTROL === "exhausted") throw new Error("EXHAUSTED_ACK");
  state.ackReceived = response.ok;
  return response;
});
startPage<Request>({
  list: async () => ({ ids: ["seed", "storage"] }),
  run: {
    kind: "host",
    async teardown(request) {
      let lateOperation: string | undefined;
      if (request.mode === "late") {
        allocationRelease.resolve();
        lateOperation = await lateAllocationSettled.promise;
      }
      // A settled proof is not a physical-shutdown claim for an unfinished owner.
      return {
        constructors: state.constructors,
        opens: state.opens,
        runtimePresent: !!runtime,
        lateOperation,
      };
    },
  },
  finish: async (ledger) => {
    const blocked =
      HOST_STORAGE_CONTROL === "blocked" && ledger[0] ? await database(ledger[0].name) : undefined;
    let remaining;
    try {
      remaining = await cleanupStorage(ledger, HOST_STORAGE_CONTROL === "blocked" ? 60 : 8000);
    } finally {
      blocked?.close();
    }

    await checkSentinels();
    const fixtureRemaining = await cleanupStorage(
      sentinels.map((name) => ({ kind: "indexeddb", name })),
    );
    if (fixtureRemaining.length) throw new Error("Fixture sentinel cleanup failed");
    channel.close();
    return remaining;
  },
});
