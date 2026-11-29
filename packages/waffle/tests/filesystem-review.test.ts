import { serviceSessions } from "./fixtures/filesystem-service-internals.js";
import { SLOT_WORDS } from "../fs/shared.js";
import { expect, test } from "bun:test";
import { statTimes } from "../testing/fixtures/file-times";
import {
  FilesystemClient,
  FilesystemService,
  createFilesystemConnection,
  createFilesystemIdentity,
  connectFilesystemIdentity,
  revokeFilesystem,
  MemoryBackend,
  SharedFilesystemState,
} from "../fs";
import { DATA_PAGE_BYTES as PAGE, DATA_PAGES_PER_SEGMENT } from "../fs/storage/storage-geometry";

const empty = new Uint8Array();

function serviceQuiescence(service: FilesystemService): Promise<void> {
  const sessions = serviceSessions(service);
  if (!(sessions instanceof Set)) throw new Error("missing service sessions");
  for (const session of sessions) {
    const done = Reflect.get(session, "quiescing");
    if (done instanceof Promise) return done;
  }
  throw new Error("missing service quiescence");
}

test("recursive directory removal returns descendant shared pages", () => {
  const backend = new MemoryBackend();
  backend.execute("writeFile", ["/dir/file"], new Uint8Array(PAGE));
  expect(backend.shared.resources().usedBytes).toBe(PAGE);
  expect(backend.execute("remove", ["/dir"], empty)).toBe(true);
  expect(backend.shared.resources().usedBytes).toBe(0);
});

test("move replaces an unpinned target without throwing or leaking", () => {
  const backend = new MemoryBackend();
  backend.execute("writeFile", ["/source"], new Uint8Array([65]));
  backend.execute("writeFile", ["/target"], new Uint8Array([66]));
  expect(backend.execute("move", ["/source", "/target"], empty)).toBe(0);
  expect(backend.execute("readFile", ["/target"], empty)).toEqual(new Uint8Array([65]));
  expect(backend.fs.lookup("/source")).toBeUndefined();
  expect(backend.shared.resources().usedBytes).toBe(PAGE);
});

test("create/remove churn does not consume all shared identities", () => {
  const backend = new MemoryBackend();
  for (let n = 0; n < 4100; n++) {
    backend.execute("writeFile", ["/file"], empty);
    expect(backend.execute("remove", ["/file"], empty)).toBe(true);
  }
  expect(backend.shared.resources().files).toBe(0);
});

test("readFile honors a truncate between length sampling and read lock", () => {
  const backend = new MemoryBackend();
  backend.execute("writeFile", ["/file"], new Uint8Array([1, 2, 3, 4]));
  const original = backend.shared.read.bind(backend.shared);
  backend.shared.read = (...args) => {
    backend.shared.resize(args[0], 0, true);
    return original(...args);
  };
  expect(backend.execute("readFile", ["/file"], empty)).toEqual(empty);
});

test("geometric growth falls back to the final available page", () => {
  const half = DATA_PAGES_PER_SEGMENT / 2;
  const state = new SharedFilesystemState(undefined, PAGE * DATA_PAGES_PER_SEGMENT);
  state.register(0, { kind: "file", ino: 1, nlink: 1, size: PAGE * half, ...statTimes(1) });
  state.register(1, { kind: "file", ino: 2, nlink: 1, size: PAGE * (half - 1), ...statTimes(1) });
  state.grow(0, PAGE * (half + 1));
  expect(state.info(0)?.capacity).toBe(PAGE * (half + 1));
  expect(state.resources().usedBytes).toBe(PAGE * DATA_PAGES_PER_SEGMENT);
});

function directFixture() {
  const pair = createFilesystemConnection();
  const client = new FilesystemClient(pair.client);
  client.shared.register(
    0,
    { kind: "file", ino: 1, nlink: 1, size: 1, ...statTimes(1) },
    new Uint8Array([65]),
  );
  client.call = () => undefined;
  const capabilities = new Int32Array(pair.client.capabilities);
  Atomics.store(capabilities, 1, 0);
  Atomics.store(capabilities, 2, 0);
  client.retain(0);
  return {
    client,
    cleanup: () => {
      client.dispose();
      pair.server.port.close();
    },
  };
}

test("an append after a coherent prefix read does not invent EOF", () => {
  const { client, cleanup } = directFixture();
  try {
    const original = client.shared.read.bind(client.shared);
    client.shared.read = (...args) => {
      const count = original(...args);
      client.shared.mutate(new Int32Array(client.connection.epoch), undefined, () =>
        client.shared.write(0, [new Uint8Array([66])], 1),
      );
      return count;
    };
    const out = new Uint8Array(1);
    expect(client.read(0, [out], 0)).toBe(1);
    expect(out[0]).toBe(65);
  } finally {
    cleanup();
  }
});

test("retained direct stat rejects a revoked connection", () => {
  const { client, cleanup } = directFixture();
  try {
    revokeFilesystem(client.connection);
    expect(() => client.stat(0)).toThrow();
  } finally {
    cleanup();
  }
});

test("cancelled allocation followed by connect installs each segment once", async () => {
  const backend = new MemoryBackend();
  const service = new FilesystemService(backend);
  const root = connectFilesystemIdentity(
    createFilesystemIdentity(undefined, PAGE * DATA_PAGES_PER_SEGMENT * 3),
  );
  service.connect(root.server);
  const client = new FilesystemClient(root.client);
  let sibling: FilesystemClient | undefined;
  try {
    await client.asyncCall("writeFile", ["/full"], new Uint8Array(PAGE * DATA_PAGES_PER_SEGMENT));
    const original = backend.execute.bind(backend);
    backend.execute = (operation, args, data) => {
      const result = original(operation, args, data);
      if (operation === "writeFile" && args[0] === "/extra") completion.cancel();
      return result;
    };
    const completion = client.submit("writeFile", ["/extra"], new Uint8Array([65]));
    try {
      await completion.value();
    } catch {
    } finally {
      completion.release();
    }
    const pair = createFilesystemConnection(root.client);
    sibling = new FilesystemClient(pair.client);
    service.connect(pair.server);
    await sibling.asyncCall("listFiles");
    expect(sibling.shared.segments.length).toBe(backend.shared.segments.length);
  } finally {
    sibling?.dispose();
    client.dispose();
    service.dispose();
  }
});

test("revoking a live in-flight writer keeps its locks and pages until it exits", async () => {
  const backend = new MemoryBackend();
  const service = new FilesystemService(backend);
  const pair = createFilesystemConnection();
  service.connect(pair.server);
  const client = new FilesystemClient(pair.client);
  try {
    await client.asyncCall("writeFile", ["/file"], new Uint8Array([65]));
    const root = await client.asyncCall("preopen", ["/"]);
    const path = await client.asyncCall("resolve", [root, "file"]);
    await client.asyncCall("retain", [path.node]);
    const handle = path.node as number;
    const epoch = new Int32Array(pair.client.epoch);
    let quiescing: Promise<void> | undefined;
    class InterruptedBytes extends Uint8Array {
      subarray(start?: number, end?: number): Uint8Array<ArrayBuffer> {
        revokeFilesystem(pair.client);
        backend.shared.unlink(handle);
        service.sweep();
        quiescing = serviceQuiescence(service);
        expect(Atomics.load(backend.shared.cells, 1)).toBe(pair.client.owner);
        expect(service.resources().retained).toBeGreaterThan(0);
        expect(backend.shared.resources().usedBytes).toBe(PAGE);
        return super.subarray(start, end);
      }
    }
    // Exercise the guest's admitted state, not the service state with an impersonated owner.
    client.shared.mutate(epoch, undefined, () =>
      client.shared.write(handle, [new InterruptedBytes([90])], 0),
    );
    await quiescing;
    service.sweep();
    expect(Atomics.load(epoch, 0) & 1).toBe(0);
    expect(Atomics.load(backend.shared.cells, 1)).toBe(0);
    expect(service.resources().retained).toBe(0);
    expect(backend.shared.resources().usedBytes).toBe(0);
  } finally {
    client.dispose();
    service.dispose();
  }
});

test("zero-byte positioned writes do not grow or timestamp a file", () => {
  const state = new SharedFilesystemState();
  state.register(
    0,
    { kind: "file", ino: 1, nlink: 1, size: 1, ...statTimes(1) },
    new Uint8Array([65]),
  );
  expect(state.write(0, [empty], 4096)).toBe(0);
  expect(state.stat(0)).toMatchObject({ size: 1, ...statTimes(1) });
  expect(state.append(0, [empty])).toEqual({ written: 0, offset: 1 });
  expect(state.stat(0)).toMatchObject({ size: 1, ...statTimes(1) });
});

test("a successful truncate returns trailing capacity for another file", () => {
  const backend = new MemoryBackend();
  backend.attachShared(SharedFilesystemState.createBuffer(), PAGE * DATA_PAGES_PER_SEGMENT);
  backend.execute("writeFile", ["/full"], new Uint8Array(PAGE * DATA_PAGES_PER_SEGMENT));
  const root = backend.execute("preopen", ["/"], empty) as number;
  const path = backend.execute("resolve", [root, "full"], empty) as { node: number };
  backend.execute("resize", [path.node, 0, true], empty);
  expect(backend.shared.resources().usedBytes).toBe(0);
  backend.execute("writeFile", ["/new"], new Uint8Array([65]));
  expect(backend.shared.resources().usedBytes).toBe(PAGE);
});

test("a failed SAB allocation rolls back all uncommitted page owners", () => {
  const state = new SharedFilesystemState(undefined, PAGE * DATA_PAGES_PER_SEGMENT * 2);
  state.register(0, {
    kind: "file",
    ino: 1,
    nlink: 1,
    size: PAGE * (DATA_PAGES_PER_SEGMENT - 1),
    ...statTimes(1),
  });
  const { backing } = state as unknown as { backing: { ensureSegment(index: number): void } };
  const original = backing.ensureSegment;
  let refusals = 0;
  backing.ensureSegment = (index) => {
    if (index === 1) {
      refusals++;
      throw new RangeError("injected SAB allocation failure");
    }
    original.call(backing, index);
  };
  try {
    expect(() =>
      state.register(1, { kind: "file", ino: 2, nlink: 1, size: PAGE * 2, ...statTimes(1) }),
    ).toThrow("shared filesystem segment allocation failed");
    expect(refusals).toBe(1);
  } finally {
    backing.ensureSegment = original;
  }
  expect(Array.from(state.owners).filter((owner) => owner !== 0).length).toBe(
    DATA_PAGES_PER_SEGMENT - 1,
  );
  state.register(2, { kind: "file", ino: 3, nlink: 1, size: PAGE, ...statTimes(1) });
  expect(state.resources().usedBytes).toBe(PAGE * DATA_PAGES_PER_SEGMENT);
});

test("shared stat cannot observe a torn two-word timestamp", () => {
  const state = new SharedFilesystemState();
  const oldTime = 0x1ffffffffn;
  const newTime = 0x200000000n;
  state.register(
    0,
    { kind: "file", ino: 1, nlink: 1, size: 1, atime: oldTime, mtime: oldTime, ctime: oldTime },
    new Uint8Array([65]),
  );
  const originalLoad = Atomics.load;
  let intercepted = false;
  Atomics.load = ((...args: any[]) => {
    const value = Reflect.apply(originalLoad, Atomics, args);
    // Slot 1's mtime is its words 2 and 3, the 64-bit cell (SLOT_WORDS + 2) / 2.
    if (!intercepted && args[0] instanceof BigUint64Array && args[1] === (SLOT_WORDS + 2) / 2) {
      intercepted = true;
      // An actual competing writer can enter only if the metadata reader has no file lock.
      if (originalLoad(state.slots, SLOT_WORDS + 8) === 0)
        state.setTimes(0, null, newTime, newTime);
    }
    return value;
  }) as typeof Atomics.load;
  try {
    expect([oldTime, newTime]).toContain(state.stat(0)!.mtime);
    expect(intercepted).toBe(true);
  } finally {
    Atomics.load = originalLoad;
  }
});
