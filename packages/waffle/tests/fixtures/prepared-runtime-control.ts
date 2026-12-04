import assert from "node:assert/strict";
import manifest from "../../package.json" with { type: "json" };
const mode = process.argv[2]!;
// Neither the omission default nor an explicit declaration may inspect the host. Only Web Locks
// detection (the filesystem Worker's exit watch) may look, and finds none, as on Bun.
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: new Proxy(
    {},
    {
      get(_, key) {
        if (key === "locks") return undefined;
        throw new Error("prepared shared-memory selection read navigator");
      },
    },
  ),
});
const nativeWorker = Worker;
const nativeShared = SharedArrayBuffer;
let workers = 0;
let backing = 0;
const owned: Worker[] = [];
globalThis.SharedArrayBuffer = new Proxy(nativeShared, {
  construct(target, args) {
    backing++;
    return Reflect.construct(target, args);
  },
});
globalThis.Worker = new Proxy(nativeWorker, {
  construct(target, args) {
    workers++;
    const worker = Reflect.construct(target, args);
    owned.push(worker);
    return worker;
  },
});
const prepared = new URL(manifest.exports["."].node, new URL("../../", import.meta.url));
const api: typeof import("../../index.js") = await import(prepared.href);
const { testSharedMemory } = await import("./shared-memory-platform.js");
const options = {
  workers: { fs: new URL("browser/fs-worker.js", prepared) },
  filesystem: {
    storage: "memory" as const,
  },
};
assert.throws(() => api.createRuntime({ ...options, sharedMemory: testSharedMemory }), TypeError);
const issued = api.declareSharedMemoryPlatform(
  mode === "bounded"
    ? {
        kind: "bounded",
        budgetBytes: api.bytes(3 * 1024 ** 3),
        counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
      }
    : { kind: "unbounded" },
);
assert.throws(() => api.createRuntime({ ...options, sharedMemory: { ...issued } }), TypeError);
assert.throws(
  () =>
    api.createRuntime({ ...options, sharedMemory: { kind: "unbounded", source: "application" } }),
  TypeError,
);
assert.deepEqual([workers, backing], [0, 0]);
const runtime = api.createRuntime({
  ...options,
  ...(mode === "default" ? {} : { sharedMemory: issued }),
});
try {
  await runtime.filesystem.writeFile("/prepared-control", "ok");
  assert.equal(
    new TextDecoder().decode(await runtime.filesystem.readFile("/prepared-control")),
    "ok",
  );
  assert.equal(
    runtime.sharedMemory.snapshot().platform.source,
    mode === "default" ? "default" : "application",
  );
  assert.equal(
    runtime.sharedMemory.snapshot().platform.kind,
    mode === "bounded" ? "bounded" : "unbounded",
  );
  assert.equal(workers, 1);
} finally {
  await runtime.dispose();
  await Promise.all(owned.map((worker) => worker.terminate()));
}
