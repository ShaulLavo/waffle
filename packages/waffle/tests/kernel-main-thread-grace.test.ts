import { afterEach, expect, test } from "bun:test";
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js";
import type { KernelWorkerRequest, KernelWorkerResponse } from "../vfs/worker/protocol.js";

// The kernel's dispose and failed-init replies let its owner stop the Worker. Each waits for a
// main-thread round trip first, so WebKit has finished delivering every IndexedDB reply the
// kernel observed (vfs/worker/main-thread-grace.ts).

const restores: (() => void)[] = [];

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

/** A `navigator.locks` whose `query()` answers only when the test says so. */
function heldQueries() {
  const pending: (() => void)[] = [];
  const locks = {
    query: () => {
      const { promise, resolve } = Promise.withResolvers<{ held: []; pending: [] }>();
      pending.push(() => resolve({ held: [], pending: [] }));
      return promise;
    },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: { locks },
  });
  restores.push(() => {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  return {
    get waiting() {
      return pending.length;
    },
    answer: () => {
      for (const resolve of pending.splice(0)) resolve();
    },
  };
}

/** Run `request` and report its reply once the kernel hands it to the owner. */
function deliveredReply(host: VfsKernelWorkerHost, request: KernelWorkerRequest) {
  let reply: KernelWorkerResponse | undefined;
  const done = host.handleRequest(request, 0, async (handled) => {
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

test("a dispose reply waits for the main thread's answer, and other replies do not", async () => {
  const queries = heldQueries();
  const host = new VfsKernelWorkerHost();
  const init = deliveredReply(host, {
    id: 1,
    type: "init",
    config: { mounts: [{ at: "/", type: "tmpfs", rootMode: 0o755 }] },
  });
  await init.done;
  expect(init.reply()?.ok).toBe(true);
  expect(queries.waiting).toBe(0);

  const dispose = deliveredReply(host, { id: 2, type: "dispose" });
  await until(() => queries.waiting === 1, "the dispose grace query");
  await Bun.sleep(20);
  expect(dispose.reply()).toBeUndefined();
  queries.answer();
  await dispose.done;
  expect(dispose.reply()).toEqual({ id: 2, ok: true });
}, 30_000);

test("a failed init reply waits for the main thread's answer", async () => {
  const queries = heldQueries();
  const host = new VfsKernelWorkerHost();
  const init = deliveredReply(host, {
    id: 1,
    type: "init",
    config: { mounts: [{ at: "/", type: "no-such-filesystem" }] },
  } as unknown as KernelWorkerRequest);
  await until(() => queries.waiting === 1, "the failed init grace query");
  await Bun.sleep(20);
  expect(init.reply()).toBeUndefined();
  queries.answer();
  await init.done;
  expect(init.reply()?.ok).toBe(false);
}, 30_000);

test("a dispose reply needs no grace where the scope has no Web Locks", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: {} });
  restores.push(() => {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  const host = new VfsKernelWorkerHost();
  const dispose = deliveredReply(host, { id: 1, type: "dispose" });
  await dispose.done;
  expect(dispose.reply()).toEqual({ id: 1, ok: true });
}, 30_000);
