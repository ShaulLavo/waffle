import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { NetNamespace } from "../browser/net/helper.js";
import {
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js";
import { loopbackFetchPairs } from "./loopback-fetch-fixture.js";

useGlobalWorkerRestore(afterEach);
const pair = loopbackFetchPairs(afterEach);

let started = 0;
class CountingWorker extends realGlobalWorker {
  constructor(...args: ConstructorParameters<typeof realGlobalWorker>) {
    super(...args);
    started++;
  }
}

function trackDispose(namespace: NetNamespace, counter: { count: number }): NetNamespace {
  const dispose = namespace.dispose.bind(namespace);
  namespace.dispose = () => {
    counter.count++;
    dispose();
  };
  return namespace;
}

// Namespace creation waits for `release`, so it finishes only after the test that asked has ended.
const release = Promise.withResolvers<void>();
let created: Promise<NetNamespace> | undefined;
const disposed = { count: 0 };
let createSpy: ReturnType<typeof spyOn<typeof NetNamespace, "create">> | undefined;
let setup: Promise<unknown> | undefined;

afterAll(() => {
  release.resolve();
  createSpy?.mockRestore();
  createSpy = undefined;
});

// The test ends, as a timed-out one does, while the pair's namespace is still being created.
test("a test that ends during a pair's setup", () => {
  swapGlobalWorker(CountingWorker);
  const create = NetNamespace.create.bind(NetNamespace);
  createSpy = spyOn(NetNamespace, "create").mockImplementation((...args) => {
    created = release.promise.then(async () => trackDispose(await create(...args), disposed));
    return created;
  });
  setup = pair().catch((error: unknown) => error);
});

test("a pair set up for an ended test disposes its namespace and starts no Worker", async () => {
  swapGlobalWorker(CountingWorker);
  try {
    release.resolve();
    await created;
    const result = await setup;
    expect(started).toBe(0);
    expect(disposed.count).toBe(1);
    expect(result).toBeInstanceOf(Error);
    expect(result instanceof Error ? result.message : "").toBe(
      "The test ended before its loopback pair started",
    );
  } finally {
    createSpy?.mockRestore();
    createSpy = undefined;
  }
});

test("a scope ending while pair Workers are starting terminates them and disposes the namespace", async () => {
  let live = 0;
  let spawned = 0;
  const closedNamespace = { count: 0 };
  const bothSpawned = Promise.withResolvers<void>();
  class StalledWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    private terminated = false;
    constructor() {
      live++;
      spawned++;
      if (spawned === 2) bothSpawned.resolve();
    }
    postMessage(): void {
      // Hold readiness so the scope closes while pair() is awaiting server/client ready.
    }
    terminate(): void {
      if (this.terminated) return;
      this.terminated = true;
      live--;
    }
  }
  swapGlobalWorker(StalledWorker);
  const create = NetNamespace.create.bind(NetNamespace);
  const spy = spyOn(NetNamespace, "create").mockImplementation(async (...args) =>
    trackDispose(await create(...args), closedNamespace),
  );
  let teardown: (() => void) | undefined;
  const register: typeof afterEach = (hook) => {
    teardown = () => {
      void hook(() => {});
    };
  };
  const scopedPair = loopbackFetchPairs(register);
  try {
    const pending = scopedPair().catch((error: unknown) => error);
    await bothSpawned.promise;
    expect(live).toBe(2);
    teardown?.();
    const result = await pending;
    expect(live).toBe(0);
    expect(closedNamespace.count).toBe(1);
    expect(result).toBeInstanceOf(Error);
    expect(result instanceof Error ? result.message : "").toBe(
      "The test ended before its loopback pair started",
    );
  } finally {
    teardown?.();
    spy.mockRestore();
  }
});
