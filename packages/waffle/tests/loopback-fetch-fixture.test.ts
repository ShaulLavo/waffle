import { afterEach, type beforeEach, expect, spyOn, test } from "bun:test";
import { NetHelper, NetNamespace } from "../browser/net/helper.js";
import {
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js";
import { loopbackFetchPairs } from "./loopback-fetch-fixture.js";

const ENDED_BEFORE_START = "The test ended before its loopback pair started";

useGlobalWorkerRestore(afterEach);

function drainCleanups(steps: readonly (() => void)[]): void {
  let firstError: unknown;
  let failed = false;
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      if (failed) continue;
      firstError = error;
      failed = true;
    }
  }
  if (failed) throw firstError;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  drainCleanups(cleanups.splice(0).reverse());
});

function registerCleanup(cleanup: () => void): void {
  cleanups.push(cleanup);
}

function trackDispose(namespace: NetNamespace, counter: { count: number }): NetNamespace {
  const dispose = namespace.dispose.bind(namespace);
  namespace.dispose = () => {
    counter.count++;
    dispose();
  };
  return namespace;
}

function countWorkers(): { readonly started: () => number } {
  let started = 0;
  class CountingWorker extends realGlobalWorker {
    constructor(...args: ConstructorParameters<typeof realGlobalWorker>) {
      super(...args);
      started++;
    }
  }
  swapGlobalWorker(CountingWorker);
  return { started: () => started };
}

function spyNamespaceDispose(disposed: { count: number }): void {
  const create = NetNamespace.create.bind(NetNamespace);
  const spy = spyOn(NetNamespace, "create").mockImplementation(async (...args) =>
    trackDispose(await create(...args), disposed),
  );
  registerCleanup(() => spy.mockRestore());
}

function createHarness() {
  let runBefore: (() => void) | undefined;
  let runAfter: (() => void) | undefined;
  const before: typeof beforeEach = (hook) => {
    runBefore = () => {
      void hook(() => {});
    };
  };
  const after: typeof afterEach = (hook) => {
    runAfter = () => {
      void hook(() => {});
    };
  };
  const openPairs = loopbackFetchPairs(before, after);
  registerCleanup(() => runAfter?.());
  return {
    openPairs,
    startTest: () => runBefore?.(),
    endTest: () => runAfter?.(),
  };
}

function expectEndedError(result: unknown): void {
  expect(result).toBeInstanceOf(Error);
  expect(result instanceof Error ? result.message : "").toBe(ENDED_BEFORE_START);
}

test("a test that ends during NetNamespace.create disposes the namespace and starts no Worker", async () => {
  const workers = countWorkers();
  const release = Promise.withResolvers<void>();
  registerCleanup(() => release.resolve());
  const disposed = { count: 0 };
  let created: Promise<NetNamespace> | undefined;
  const create = NetNamespace.create.bind(NetNamespace);
  const createSpy = spyOn(NetNamespace, "create").mockImplementation((...args) => {
    created = release.promise.then(async () => trackDispose(await create(...args), disposed));
    return created;
  });
  registerCleanup(() => createSpy.mockRestore());

  const { openPairs, startTest, endTest } = createHarness();
  startTest();
  const pair = openPairs();
  const setup = pair().catch((error: unknown) => error);
  endTest();

  release.resolve();
  await created;
  const result = await setup;
  expect(workers.started()).toBe(0);
  expect(disposed.count).toBe(1);
  expectEndedError(result);
});

test("a late pair() call after teardown rejects without allocating, even after the next test starts", async () => {
  const workers = countWorkers();
  let createCalls = 0;
  const create = NetNamespace.create.bind(NetNamespace);
  const createSpy = spyOn(NetNamespace, "create").mockImplementation((...args) => {
    createCalls++;
    return create(...args);
  });
  registerCleanup(() => createSpy.mockRestore());

  const { openPairs, startTest, endTest } = createHarness();
  startTest();
  const firstTestPair = openPairs();
  endTest();

  // Calling the ended test's pair or binding outside any test must reject without allocating.
  const betweenTests = await firstTestPair().catch((error: unknown) => error);
  const outsideTest = await openPairs()().catch((error: unknown) => error);
  expectEndedError(betweenTests);
  expectEndedError(outsideTest);
  expect(createCalls).toBe(0);
  expect(workers.started()).toBe(0);

  // Starting the next test must not let the first test's continuation borrow its scope.
  startTest();
  const lateAfterNextStart = await firstTestPair().catch((error: unknown) => error);
  expectEndedError(lateAfterNextStart);
  expect(createCalls).toBe(0);
  expect(workers.started()).toBe(0);
});

test("a scope ending while pair Workers are starting terminates them and disposes the namespace", async () => {
  let live = 0;
  let spawned = 0;
  const disposed = { count: 0 };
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
  spyNamespaceDispose(disposed);

  const { openPairs, startTest, endTest } = createHarness();
  startTest();
  const pair = openPairs();
  const pending = pair().catch((error: unknown) => error);
  await bothSpawned.promise;
  expect(live).toBe(2);

  endTest();
  const result = await pending;
  expect(live).toBe(0);
  expect(disposed.count).toBe(1);
  expectEndedError(result);
});

test.each([
  { label: "client", failOnAttempt: 1 },
  { label: "server", failOnAttempt: 2 },
])(
  "a throwing $label helper disposer still rejects held listen calls, terminates both Workers, and disposes the namespace",
  async ({ failOnAttempt }) => {
    let live = 0;
    const disposed = { count: 0 };
    const listenHeld = Promise.withResolvers<void>();
    class HeldListenWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      private terminated = false;
      constructor() {
        live++;
      }
      postMessage(message: unknown): void {
        if (typeof message === "object" && message !== null && "ring" in message) {
          queueMicrotask(() => {
            this.onmessage?.(new MessageEvent("message", { data: { kind: "ready" } }));
          });
          return;
        }
        listenHeld.resolve();
      }
      terminate(): void {
        if (this.terminated) return;
        this.terminated = true;
        live--;
      }
    }
    swapGlobalWorker(HeldListenWorker);
    spyNamespaceDispose(disposed);

    let disposeAttempts = 0;
    const realDispose = NetHelper.prototype.dispose;
    const disposeSpy = spyOn(NetHelper.prototype, "dispose").mockImplementation(function (
      this: NetHelper,
    ) {
      disposeAttempts++;
      realDispose.call(this);
      if (disposeAttempts === failOnAttempt) throw Error("helper dispose failed");
    });
    registerCleanup(() => disposeSpy.mockRestore());

    const { openPairs, startTest, endTest } = createHarness();
    startTest();
    const pair = openPairs();
    const pending = pair().catch((error: unknown) => error);
    await listenHeld.promise;
    expect(live).toBe(2);

    expect(() => endTest()).toThrow("helper dispose failed");
    const result = await pending;
    expectEndedError(result);
    expect(live).toBe(0);
    expect(disposeAttempts).toBe(2);
    expect(disposed.count).toBe(1);
  },
);

test("a failing second Worker constructor tears down the first Worker and namespace without an unhandled rejection", async () => {
  let live = 0;
  let attempts = 0;
  const disposed = { count: 0 };
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  registerCleanup(() => process.off("unhandledRejection", onUnhandled));

  class SecondFailsWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    private terminated = false;
    constructor() {
      attempts++;
      if (attempts === 2) throw Error("second worker failed");
      live++;
    }
    postMessage(): void {
      // Leave the first worker's ready promise unsettled until teardown closes it.
    }
    terminate(): void {
      if (this.terminated) return;
      this.terminated = true;
      live--;
    }
  }
  swapGlobalWorker(SecondFailsWorker);
  spyNamespaceDispose(disposed);

  const { openPairs, startTest, endTest } = createHarness();
  startTest();
  const pair = openPairs();
  const result = await pair().catch((error: unknown) => error);
  expect(result).toBeInstanceOf(Error);
  expect(result instanceof Error ? result.message : "").toBe("second worker failed");
  expect(live).toBe(1);

  endTest();
  await Bun.sleep(0);
  expect(live).toBe(0);
  expect(disposed.count).toBe(1);
  expect(unhandled).toEqual([]);
});
