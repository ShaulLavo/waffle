import { afterEach, expect, test } from "bun:test";
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js";
import { mainThreadGrace } from "../vfs/worker/main-thread-grace.js";
import type { KernelWorkerRequest, KernelWorkerResponse } from "../vfs/worker/protocol.js";

// The kernel's dispose and failed-init replies let its owner stop the Worker. Each waits for a
// main-thread round trip first, so WebKit has finished delivering every IndexedDB reply the
// kernel observed (vfs/worker/main-thread-grace.ts). The wait is bounded.

const restores: (() => void)[] = [];

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

function installNavigator(value: object): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value });
  restores.push(() => {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
}

/** A `navigator.locks` whose `query()` answers only when the test says so, logging both. */
function heldQueries(log: string[]) {
  const pending: (() => void)[] = [];
  installNavigator({
    locks: {
      query: () => {
        log.push("query");
        const { promise, resolve } = Promise.withResolvers<{ held: []; pending: [] }>();
        pending.push(() => resolve({ held: [], pending: [] }));
        return promise;
      },
    },
  });
  return {
    get waiting() {
      return pending.length;
    },
    answer: () => {
      log.push("answered");
      for (const resolve of pending.splice(0)) resolve();
    },
  };
}

/** Run `request`; its reply is logged when the kernel hands it to the owner. */
function deliveredReply(host: VfsKernelWorkerHost, request: KernelWorkerRequest, log: string[]) {
  let reply: KernelWorkerResponse | undefined;
  const done = host.handleRequest(request, 0, async (handled) => {
    log.push(`reply ${request.type}`);
    reply = handled.response;
  });
  return { done, reply: () => reply };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(1);
  }
}

test("a dispose reply goes out only after the main thread's answer; init's does not wait", async () => {
  const log: string[] = [];
  const queries = heldQueries(log);
  const host = new VfsKernelWorkerHost();
  const init = deliveredReply(
    host,
    { id: 1, type: "init", config: { mounts: [{ at: "/", type: "tmpfs", rootMode: 0o755 }] } },
    log,
  );
  await init.done;
  expect(init.reply()?.ok).toBe(true);

  const dispose = deliveredReply(host, { id: 2, type: "dispose" }, log);
  await until(() => queries.waiting === 1, "the dispose grace query");
  queries.answer();
  await dispose.done;
  expect(dispose.reply()).toEqual({ id: 2, ok: true });
  expect(log).toEqual(["reply init", "query", "answered", "reply dispose"]);
}, 30_000);

test("a failed init reply goes out only after the main thread's answer", async () => {
  const log: string[] = [];
  const queries = heldQueries(log);
  const host = new VfsKernelWorkerHost();
  const init = deliveredReply(
    host,
    {
      id: 1,
      type: "init",
      config: { mounts: [{ at: "/", type: "no-such-filesystem" }] },
    } as unknown as KernelWorkerRequest,
    log,
  );
  await until(() => queries.waiting === 1, "the failed init grace query");
  queries.answer();
  await init.done;
  expect(init.reply()?.ok).toBe(false);
  expect(log).toEqual(["query", "answered", "reply init"]);
}, 30_000);

test("a query that never answers delays a dispose reply by the bound, unordered", async () => {
  const log: string[] = [];
  heldQueries(log);
  const host = new VfsKernelWorkerHost();
  const dispose = deliveredReply(host, { id: 1, type: "dispose" }, log);
  await dispose.done;
  expect(dispose.reply()).toEqual({ id: 1, ok: true });
  expect(log).toEqual(["query", "reply dispose"]);
}, 30_000);

/** Timers armed and not yet cleared while the test runs. */
function armedTimers(): Set<unknown> {
  const armed = new Set<unknown>();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const timer = set(...args);
    armed.add(timer);
    return timer;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer?: Parameters<typeof clearTimeout>[0]) => {
    armed.delete(timer);
    clear(timer);
  }) as typeof clearTimeout;
  restores.push(() => {
    globalThis.setTimeout = set;
    globalThis.clearTimeout = clear;
  });
  return armed;
}

test("a query that throws synchronously still lets dispose reply, with no timer left", async () => {
  const log: string[] = [];
  installNavigator({
    locks: {
      query: () => {
        log.push("query");
        throw new Error("lock manager gone");
      },
    },
  });
  const armed = armedTimers();
  expect(await mainThreadGrace()).toBe(false);
  expect(armed.size).toBe(0);

  const host = new VfsKernelWorkerHost();
  const dispose = deliveredReply(host, { id: 1, type: "dispose" }, log);
  await dispose.done;
  expect(dispose.reply()).toEqual({ id: 1, ok: true });
  expect(log).toEqual(["query", "query", "reply dispose"]);
  expect(armed.size).toBe(0);
}, 30_000);

test("the grace reports whether the main thread answered", async () => {
  installNavigator({});
  expect(await mainThreadGrace()).toBe(false);
  installNavigator({ locks: { query: () => Promise.reject(new Error("refused")) } });
  expect(await mainThreadGrace()).toBe(false);
  installNavigator({ locks: { query: () => new Promise(() => {}) } });
  expect(await mainThreadGrace(10)).toBe(false);
  installNavigator({ locks: { query: async () => ({ held: [], pending: [] }) } });
  expect(await mainThreadGrace()).toBe(true);
}, 30_000);
