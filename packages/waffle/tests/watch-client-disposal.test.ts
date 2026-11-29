import { expect, spyOn, test } from "bun:test";
import { getEventListeners } from "node:events";
import {
  FilesystemClient,
  FilesystemError,
  FilesystemService,
  MemoryBackend,
} from "../fs/index.js";
import { createFilesystemConnection, isRevoked } from "../fs/protocol.js";

function fixture() {
  const backend = new MemoryBackend();
  const service = new FilesystemService(backend);
  const pair = createFilesystemConnection();
  service.connect(pair.server);
  const client = new FilesystemClient(pair.client);
  const writeStarted = Promise.withResolvers<void>();
  const writeGate = Promise.withResolvers<void>();
  const reaped = Promise.withResolvers<void>();
  const releaseWatch = backend.shared.watch.release.bind(backend.shared.watch);
  backend.shared.watch.release = () => {
    releaseWatch();
    reaped.resolve();
  };
  const execute = backend.execute.bind(backend);
  backend.execute = (operation, args, data) => {
    if (operation !== "write") return execute(operation, args, data);
    writeStarted.resolve();
    return writeGate.promise.then(() => execute(operation, args, data));
  };
  const port = pair.client.port;
  const post = port.postMessage;
  const closePort = port.close.bind(port);
  const shutdown: string[] = [];
  port.postMessage = (
    message: { sweep?: boolean },
    transfer?: Transferable[] | StructuredSerializeOptions,
  ) => {
    if (message.sweep) shutdown.push(`sweep:${isRevoked(pair.client)}`);
    Reflect.apply(post, port, [message, transfer]);
  };
  port.close = () => {
    shutdown.push(`close:${isRevoked(pair.client)}`);
    closePort();
  };
  const call = client.asyncCall.bind(client);
  const calls: string[] = [];
  client.asyncCall = (operation, ...args) => {
    calls.push(operation);
    return call(operation, ...args);
  };
  return {
    backend,
    client,
    calls,
    async prepareWrite() {
      await client.asyncCall("writeFile", ["/file"], new Uint8Array([1]));
      const root: number = await client.asyncCall("preopen", ["/"]);
      const path: { node: number } = await client.asyncCall("resolve", [root, "file"]);
      client.retain(path.node);
      return { root, handle: path.node };
    },
    async deferWrite(handle: number) {
      const completion = client.submit("write", [handle, 0], new Uint8Array([2]));
      const receive = port.onmessage!;
      port.onmessage = (event) => {
        if (event.data.completed === completion.id) return;
        receive.call(port, event);
      };
      client.trackDeferredWrite(completion, () => completion.release());
      await writeStarted.promise;
    },
    expectDeferredDisposal() {
      expect(client.hasDeferredWrites()).toBe(true);
      expect(isRevoked(pair.client)).toBe(false);
      expect(shutdown).toEqual([]);
      expect(backend.shared.watch.active).toBe(true);
    },
    async expectFinalDisposal() {
      writeGate.resolve();
      expect(await client.settleDeferredWrites()).toBe(true);
      await reaped.promise;
      client.dispose();
      expect(shutdown).toEqual(["sweep:true", "close:true"]);
      expect(client.completions.size).toBe(0);
      expect(backend.shared.watch.active).toBe(false);
    },
    async close() {
      writeGate.resolve();
      try {
        client.dispose();
        await service.shutdown();
        await client.settleDeferredWrites();
      } finally {
        if (!shutdown.includes("close:true")) closePort();
      }
    },
  };
}

function observeReadReply(client: FilesystemClient): Promise<void> {
  const read = Promise.withResolvers<void>();
  const call = client.asyncCall.bind(client);
  client.asyncCall = async (operation, ...args) => {
    const value = await call(operation, ...args);
    if (operation === "watchRead") read.resolve();
    return value;
  };
  return read.promise;
}

function disposeAndCountWokenWaiters(client: FilesystemClient): number {
  const ring = client.shared.watch;
  const notify = Atomics.notify;
  let woken = 0;
  const spy = spyOn(Atomics, "notify").mockImplementation((cells, word, count) => {
    const result = Reflect.apply(notify, Atomics, [cells, word, count]);
    if (
      cells.buffer === ring.cells.buffer &&
      cells.byteOffset === ring.cells.byteOffset &&
      word === 3
    )
      woken += result;
    return result;
  });
  try {
    client.dispose();
    return woken;
  } finally {
    spy.mockRestore();
  }
}

function forwardSignal(signal: AbortSignal): AbortSignal {
  return new Proxy(signal, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function disposeParkedWatch({
  deferred,
  forwarded = false,
  removalError,
}: {
  deferred: boolean;
  forwarded?: boolean;
  removalError?: Error;
}): Promise<void> {
  const owned = fixture();
  const { client, calls } = owned;
  const controller = new AbortController();
  const removed = spyOn(controller.signal, "removeEventListener");
  if (removalError)
    removed.mockImplementation(() => {
      throw removalError;
    });
  try {
    const { root, handle } = await owned.prepareWrite();
    const signal = forwarded ? forwardSignal(controller.signal) : controller.signal;
    const watcher = await client.watch(root, { signal });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    const read = observeReadReply(client);
    const next = watcher.next();
    await read;
    // A real port turn runs after the watch's read continuation parks.
    if (deferred) await owned.deferWrite(handle);
    else await client.asyncCall("stat", [root]);
    const ordinary = client.submit("stat", [root]);
    expect(client.completions.get(ordinary.id)).toBe(ordinary);
    expect(disposeAndCountWokenWaiters(client)).toBe(1);
    await expect(next).resolves.toEqual({ kind: "closed", events: [] });
    expect(client.completions.has(ordinary.id)).toBe(false);
    expect(Reflect.get(client, "watchers")?.size).toBe(0);
    if (deferred) owned.expectDeferredDisposal();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(removed).toHaveBeenCalledTimes(1);
    controller.abort();
    await watcher.close();
    expect(calls.filter((operation) => operation === "watchClose")).toEqual([]);
    await owned.expectFinalDisposal();
    expect(removed).toHaveBeenCalledTimes(1);
  } finally {
    removed.mockRestore();
    await owned.close();
  }
}

test("deferred disposal detaches a watch parked on its readiness word", () =>
  disposeParkedWatch({ deferred: true }));

test("deferred disposal detaches a parked watch when listener removal is overridden", () =>
  disposeParkedWatch({ deferred: true, removalError: new Error("signal removal failed") }));

test("immediate disposal detaches a watch and closes the port when listener removal is overridden", () =>
  disposeParkedWatch({ deferred: false, removalError: new Error("signal removal failed") }));

test("deferred disposal detaches a parked watch on a forwarded signal", () =>
  disposeParkedWatch({ deferred: true, forwarded: true }));

test("public close removes a forwarded listener and closes the service watch", async () => {
  const owned = fixture();
  const controller = new AbortController();
  try {
    const root: number = await owned.client.asyncCall("preopen", ["/"]);
    const watch = await owned.client.watch(root, { signal: forwardSignal(controller.signal) });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    await watch.close();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(owned.calls.filter((operation) => operation === "watchClose")).toEqual(["watchClose"]);
    await expect(watch.next()).resolves.toEqual({ kind: "closed", events: [] });
  } finally {
    await owned.close();
  }
});

function wrapSignalListeners(signal: AbortSignal): () => number {
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  const wrappers = new Map<EventListenerOrEventListenerObject, EventListener>();
  let calls = 0;
  signal.addEventListener = (
    ...[type, listener, options]: Parameters<AbortSignal["addEventListener"]>
  ) => {
    if (typeof listener !== "function") {
      add(type, listener, options);
      return;
    }
    const wrapped: EventListener = (event) => {
      calls++;
      listener(event);
    };
    wrappers.set(listener, wrapped);
    add(type, wrapped, options);
  };
  signal.removeEventListener = (
    ...[type, listener, options]: Parameters<AbortSignal["removeEventListener"]>
  ) => {
    const wrapped = listener && wrappers.get(listener);
    if (listener) wrappers.delete(listener);
    remove(type, wrapped ?? listener, options);
  };
  return () => calls;
}

test.each(["close", "dispose"])(
  "%s removes the abort adapter's registered wrapper",
  async (kind) => {
    const owned = fixture();
    const controller = new AbortController();
    const wrapperCalls = wrapSignalListeners(controller.signal);
    try {
      const root: number = await owned.client.asyncCall("preopen", ["/"]);
      const watch = await owned.client.watch(root, { signal: controller.signal });
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
      if (kind === "dispose") {
        owned.client.dispose();
        await owned.expectFinalDisposal();
      } else await watch.close();
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      controller.abort();
      expect(wrapperCalls()).toBe(0);
      await expect(watch.next()).resolves.toEqual({ kind: "closed", events: [] });
    } finally {
      await owned.close();
    }
  },
);

test("disposal disarms a listener it cannot remove and closes unrelated watches", async () => {
  const owned = fixture();
  const controller = new AbortController();
  const removal = spyOn(controller.signal, "removeEventListener").mockImplementation(() => {
    throw new Error("forwarded signal removal failed");
  });
  try {
    const root: number = await owned.client.asyncCall("preopen", ["/"]);
    const watch = await owned.client.watch(root, { signal: forwardSignal(controller.signal) });
    const close = spyOn(watch, "close");
    const other = await owned.client.watch(root);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    owned.client.dispose();
    await expect(watch.next()).resolves.toEqual({ kind: "closed", events: [] });
    await expect(other.next()).resolves.toEqual({ kind: "closed", events: [] });
    controller.abort();
    expect(close).not.toHaveBeenCalled();
    await owned.expectFinalDisposal();
  } finally {
    removal.mockRestore();
    await owned.close();
  }
});

test("public close detaches the listener and reports a real service watchClose error", async () => {
  const owned = fixture();
  const { client, calls } = owned;
  const controller = new AbortController();
  const removed = spyOn(controller.signal, "removeEventListener").mockImplementation(() => {
    throw new Error("signal removal failed");
  });
  let closeRequests = 0;
  try {
    const root: number = await client.asyncCall("preopen", ["/"]);
    const watcher = await client.watch(root, { signal: controller.signal });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    Object.assign(owned.backend, {
      watchClose() {
        closeRequests++;
        throw new FilesystemError(5);
      },
    });
    const failure = await watcher.close().catch((error: unknown) => error);
    expect(failure).toMatchObject({ errno: 5 });
    await watcher.close();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(removed).toHaveBeenCalledTimes(1);
    expect(closeRequests).toBe(1);
    expect(calls.filter((operation) => operation === "watchClose")).toEqual(["watchClose"]);
    await expect(watcher.next()).resolves.toEqual({ kind: "closed", events: [] });
    controller.abort();
  } finally {
    removed.mockRestore();
    await owned.close();
  }
});

test("a consumed successful watchOpen cannot register locally after deferred disposal", async () => {
  const owned = fixture();
  const { client, calls } = owned;
  const controller = new AbortController();
  const added = spyOn(controller.signal, "addEventListener");
  const opened = Promise.withResolvers<number>();
  const deliver = Promise.withResolvers<void>();
  try {
    const { root, handle } = await owned.prepareWrite();
    const call = client.asyncCall.bind(client);
    client.asyncCall = async (operation, ...args) => {
      const value = await call(operation, ...args);
      if (operation !== "watchOpen") return value;
      opened.resolve(value);
      await deliver.promise;
      return value;
    };
    const watching = client.watch(root, { signal: controller.signal });
    void watching.catch(() => {});
    expect(await opened.promise).toBeGreaterThan(0);
    expect(client.completions.size).toBe(0);
    expect(owned.backend.shared.watch.cells[0]).toBe(1);
    await owned.deferWrite(handle);
    client.dispose();
    owned.expectDeferredDisposal();
    deliver.resolve();
    await expect(watching).rejects.toMatchObject({ errno: 11 });
    expect(added).toHaveBeenCalledTimes(0);
    expect(calls.filter((operation) => operation === "watchClose")).toEqual([]);
    await owned.expectFinalDisposal();
  } finally {
    deliver.resolve();
    added.mockRestore();
    await owned.close();
  }
});
