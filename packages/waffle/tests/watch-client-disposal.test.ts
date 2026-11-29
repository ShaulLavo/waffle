import { expect, spyOn, test } from "bun:test";
import { FilesystemClient, FilesystemService, MemoryBackend } from "../fs/index.js";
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
  const close = port.close.bind(port);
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
    close();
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
      expect(shutdown).toEqual(["sweep:true", "close:true"]);
      await reaped.promise;
      expect(backend.shared.watch.active).toBe(false);
    },
    async close() {
      writeGate.resolve();
      client.dispose();
      await service.shutdown();
      await client.settleDeferredWrites();
    },
  };
}

test("deferred disposal detaches a watch parked on its readiness word", async () => {
  const owned = fixture();
  const { client, calls } = owned;
  const controller = new AbortController();
  const removed = spyOn(controller.signal, "removeEventListener");
  try {
    const { root, handle } = await owned.prepareWrite();
    const watcher = await client.watch(root, { signal: controller.signal });
    const read = Promise.withResolvers<void>();
    const call = client.asyncCall.bind(client);
    client.asyncCall = async (operation, ...args) => {
      const value = await call(operation, ...args);
      if (operation === "watchRead") read.resolve();
      return value;
    };
    const ring = client.shared.watch;
    const wake = ring.wake.bind(ring);
    let woken = 0;
    ring.wake = () => {
      woken += Atomics.notify(ring.cells, 3);
      wake();
    };
    const next = watcher.next();
    await read.promise;
    // Starting the write takes a port turn, after the watch's read continuation parks.
    await owned.deferWrite(handle);
    client.dispose();
    expect(woken).toBe(1);
    await expect(next).resolves.toEqual({ kind: "closed", events: [] });
    owned.expectDeferredDisposal();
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
