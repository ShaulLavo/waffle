import { serviceSessions } from "./fixtures/filesystem-service-internals.js";
import { retainedClientFixture } from "./fixtures/retained-client.js";
import { afterEach, expect, test } from "bun:test";
const workerCleanups = new Set<() => void>();
afterEach(() => {
  for (const cleanup of workerCleanups) cleanup();
  workerCleanups.clear();
});
import {
  FilesystemClient,
  FilesystemService,
  MemoryBackend,
  SharedFilesystemState,
  createFilesystemConnection,
  createFilesystemIdentity,
  revokeFilesystem,
  reapFilesystem,
  waitForFilesystemQuiescence,
} from "../fs";
import { SLOT_WORDS } from "../fs/shared";
import { FilesystemSection, isRevoked } from "../fs/protocol";
import {
  auditFilesystem,
  assertFilesystemStopped,
  assertFilesystemQuiet,
} from "./filesystem-stop-observer.js";
import { ms, statTimes } from "../testing/fixtures/file-times.js";

function serviceQuiescence(service: FilesystemService): Promise<void> {
  const sessions = serviceSessions(service);
  if (!(sessions instanceof Set)) throw new Error("missing service sessions");
  for (const session of sessions) {
    const done = Reflect.get(session, "quiescing");
    if (done instanceof Promise) return done;
  }
  throw new Error("missing service quiescence");
}

function raceSectionRevocation(client: FilesystemClient, race: () => void) {
  const section = Reflect.get(client, "section") as object;
  const revoked = Reflect.get(section, "revoked") as () => boolean;
  let raced = false;
  Reflect.set(section, "revoked", () => {
    if (!raced) {
      raced = true;
      race();
    }
    return revoked();
  });
  return {
    get raced() {
      return raced;
    },
    restore() {
      Reflect.set(section, "revoked", revoked);
    },
  };
}

for (const operation of ["read", "write", "append", "resize", "setTimes", "stat"] as const)
  test(`quiescence waits for ${operation}'s held lock, then permits another owner`, async () => {
    const { client, cleanup } = retainedClientFixture();
    const compare = Atomics.compareExchange;
    let waiting: Promise<void> | undefined;
    let settled = false;
    let held = false;
    Atomics.compareExchange = ((...args: any[]) => {
      const result = Reflect.apply(compare, Atomics, args);
      if (
        !waiting &&
        args[0] === client.shared.slots &&
        args[1] === SLOT_WORDS + 8 &&
        args[2] === 0 &&
        result === 0
      ) {
        held = true;
        waiting = waitForFilesystemQuiescence(client.connection).then(() => {
          settled = true;
        });
        expect(Atomics.load(new Int32Array(client.connection.sections), 0)).toBeGreaterThan(0);
        expect(settled).toBe(false);
      }
      return result;
    }) as typeof Atomics.compareExchange;
    try {
      try {
        if (operation === "read") client.read(0, [new Uint8Array(4)], 0);
        else if (operation === "write") client.write(0, [new Uint8Array([90])], 0);
        else if (operation === "append") client.append(0, [new Uint8Array([90])]);
        else if (operation === "resize") client.resize(0, 2, false);
        else if (operation === "setTimes") client.setTimes(0, null, ms(2));
        else client.stat(0);
      } catch (error) {
        expect(error).toMatchObject({ errno: 11 });
      }
      expect(held).toBe(true);
      expect(waiting).toBeDefined();
      await waiting;
      expect(settled).toBe(true);
      expect(Atomics.load(client.shared.cells, 1)).toBe(0);
      expect(Atomics.load(client.shared.slots, SLOT_WORDS + 8)).toBe(0);
      expect(Atomics.load(new Int32Array(client.connection.sections), 0)).toBe(0);
      reapFilesystem(client.connection);
      const other = new SharedFilesystemState(
        client.connection.shared,
        client.connection.maxBytes,
        client.connection.owner + 1,
        client.connection.segments,
      );
      expect(other.read(0, [new Uint8Array(4)], 0)).toBe(4);
    } finally {
      Atomics.compareExchange = compare;
      cleanup();
    }
  });

test("revocation between section admission and its check cannot acquire a lock or mutate pages", async () => {
  const { client, cleanup } = retainedClientFixture();
  const race = raceSectionRevocation(client, () => revokeFilesystem(client.connection));
  try {
    expect(client.write(0, [new Uint8Array([90])], 0)).toBe(-11);
    expect(race.raced).toBe(true);
    await waitForFilesystemQuiescence(client.connection);
    expect(Atomics.load(client.shared.cells, 1)).toBe(0);
    expect(Atomics.load(client.shared.slots, SLOT_WORDS + 8)).toBe(0);
    const other = new SharedFilesystemState(
      client.connection.shared,
      client.connection.maxBytes,
      client.connection.owner + 1,
      client.connection.segments,
    );
    const bytes = new Uint8Array(4);
    expect(other.read(0, [bytes], 0)).toBe(4);
    expect(Array.from(bytes)).toEqual([65, 66, 67, 68]);
    expect(client.write(0, [new Uint8Array([91])], 0)).toBe(-11);
    expect(other.read(0, [bytes], 0)).toBe(4);
    expect(Array.from(bytes)).toEqual([65, 66, 67, 68]);
  } finally {
    race.restore();
    cleanup();
  }
});

test("the service keeps capabilities until an admitted entrant finishes its revocation check", async () => {
  const pair = createFilesystemConnection();
  const backend = new MemoryBackend();
  backend.fs.writeFile("/held", "seed");
  const service = new FilesystemService(backend);
  service.connect(pair.server);
  const client = new FilesystemClient(pair.client);
  let race: ReturnType<typeof raceSectionRevocation> | undefined;
  let quiescing: Promise<void> | undefined;
  try {
    const root = await client.asyncCall("preopen", ["/"]);
    const path = await client.asyncCall("resolve", [root, "held"]);
    const retained = service.resources().retained;
    race = raceSectionRevocation(client, () => {
      revokeFilesystem(client.connection);
      service.sweep();
      quiescing = serviceQuiescence(service);
      // No owner lock exists yet. Checking locks alone would drop these capabilities.
      expect(backend.shared.ownerActive(client.connection.owner)).toBe(false);
      expect(service.resources().clients).toBe(1);
      expect(service.resources().retained).toBe(retained);
    });
    expect(() => client.retain(path.node)).toThrow();
    expect(race.raced).toBe(true);
    await waitForFilesystemQuiescence(client.connection);
    await quiescing;
    service.sweep();
    expect(service.resources().clients).toBe(0);
    expect(service.resources().retained).toBe(0);
  } finally {
    race?.restore();
    client.dispose();
    service.dispose();
  }
});

test("nested file metadata locks keep their outer allocator section admitted", async () => {
  const { client, cleanup } = retainedClientFixture();
  let waiting: Promise<void> | undefined;
  let settled = false;
  try {
    client.shared.mutate(new Int32Array(client.connection.epoch), undefined, () => {
      expect(client.shared.stat(0)?.size).toBe(4);
      expect(Atomics.load(new Int32Array(client.connection.sections), 0)).toBe(1);
      waiting = waitForFilesystemQuiescence(client.connection).then(() => {
        settled = true;
      });
      expect(settled).toBe(false);
      expect(Atomics.load(client.shared.cells, 1)).toBe(client.connection.owner);
    });
    await waiting;
    expect(settled).toBe(true);
    expect(Atomics.load(new Int32Array(client.connection.sections), 0)).toBe(0);
    expect(Atomics.load(client.shared.cells, 1)).toBe(0);
  } finally {
    cleanup();
  }
});

test("a revoked live worker finishes its held write before quiescence, without a late mutation", async () => {
  const pair = createFilesystemConnection();
  const shared = new SharedFilesystemState(
    pair.client.shared,
    pair.client.maxBytes,
    pair.client.owner + 1,
    pair.client.segments,
  );
  shared.register(
    0,
    { kind: "file", ino: 1, nlink: 1, size: 4, ...statTimes(1) },
    new Uint8Array([65, 66, 67, 68]),
  );
  const capabilities = new Int32Array(pair.client.capabilities);
  Atomics.store(capabilities, 1, 0);
  Atomics.store(capabilities, 2, 0);
  const control = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(
    new URL("./fixtures/filesystem-quiescence-guest.ts", import.meta.url).href,
  );
  const cleanup = () => {
    Atomics.store(control, 0, 1);
    Atomics.notify(control, 0);
    worker.terminate();
    pair.client.port.close();
    pair.server.port.close();
  };
  workerCleanups.add(cleanup);
  let held!: () => void, finished!: (result: { written: number; late: number }) => void;
  let failHeld!: (error: unknown) => void, failFinished!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    held = resolve;
    failHeld = reject;
  });
  const done = new Promise<{ written: number; late: number }>((resolve, reject) => {
    finished = resolve;
    failFinished = reject;
  });
  worker.onmessage = ({ data }) => {
    if (data.held) held();
    else finished(data);
  };
  worker.onerror = (error) => {
    failHeld(error);
    failFinished(error);
  };
  try {
    worker.postMessage({ connection: pair.client, control: control.buffer }, [pair.client.port]);
    await ready;
    expect(shared.ownerActive(pair.client.owner)).toBe(true);
    let settled = false;
    const waiting = waitForFilesystemQuiescence(pair.client).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(Atomics.load(new Int32Array(pair.client.sections), 0)).toBe(1);
    Atomics.store(control, 0, 1);
    Atomics.notify(control, 0);
    await waiting;
    reapFilesystem(pair.client);
    // The worker remains alive for its attempted second write. Admission must reject it;
    // quiescence cannot depend on a physical termination happening promptly.
    expect(await done).toEqual({ written: 1, late: -11 });
    const bytes = new Uint8Array(4);
    expect(shared.read(0, [bytes], 0)).toBe(4);
    expect(Array.from(bytes)).toEqual([90, 66, 67, 68]);
    expect(shared.write(0, [new Uint8Array([88])], 1)).toBe(1);
    expect(shared.ownerActive(pair.client.owner)).toBe(false);
  } finally {
    cleanup();
    workerCleanups.delete(cleanup);
  }
});

for (const timing of ["pending", "before-registration"] as const)
  test(`a proven-dead reap settles a quiescence waiter (${timing})`, async () => {
    const identity = createFilesystemIdentity();
    const cells = new Int32Array(identity.sections);
    // Model a worker proven stopped after abandoning an admitted section. No live operation
    // will decrement this count. Ordinary revocation alone must never be treated as this proof.
    Atomics.store(cells, 0, 1);
    const asyncAtomics = Atomics;
    const waitAsync = asyncAtomics.waitAsync;
    let reaped = false;
    if (timing === "before-registration")
      asyncAtomics.waitAsync = (array, index, value) => {
        if (!reaped && array.buffer === identity.sections) {
          reaped = true;
          reapFilesystem(identity);
        }
        return typeof value === "number" && array instanceof Int32Array
          ? waitAsync(array, index, value)
          : waitAsync(
              new BigInt64Array(array.buffer, array.byteOffset, array.length),
              index,
              BigInt(value),
            );
      };
    let settled = false;
    const waiting = waitForFilesystemQuiescence(identity).then(() => {
      settled = true;
    });
    try {
      if (timing === "pending") reapFilesystem(identity);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(true);
      expect(Atomics.load(cells, 0)).toBe(1); // Reaping must not reset a late aborting entrant's count.
    } finally {
      asyncAtomics.waitAsync = waitAsync;
      Atomics.store(cells, 0, 0);
      Atomics.notify(cells, 0);
      await waiting;
    }
  });

test("nested sections and concurrent identity users do not announce quiescence prematurely", async () => {
  const identity = createFilesystemIdentity();
  const first = new FilesystemSection(identity);
  const second = new FilesystemSection(identity);
  first.enter();
  first.enter();
  second.enter();
  let settled = false;
  const waiting = waitForFilesystemQuiescence(identity).then(() => {
    settled = true;
  });
  try {
    first.exit();
    second.exit();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(Atomics.load(new Int32Array(identity.sections), 0)).toBe(1);
  } finally {
    first.exit();
  }
  await waiting;
  expect(settled).toBe(true);
  expect(() => first.enter()).toThrow();
  expect(Atomics.load(new Int32Array(identity.sections), 0)).toBe(0);
});

function stopObserverFixture() {
  const pair = createFilesystemConnection();
  workerCleanups.add(() => {
    pair.client.port.close();
    pair.server.port.close();
  });
  const identity = pair.client;
  const state = (revoked: () => boolean) =>
    new SharedFilesystemState(
      identity.shared,
      identity.maxBytes,
      identity.owner,
      identity.segments,
      new FilesystemSection(identity, revoked),
    );
  const shared = state(() => isRevoked(identity));
  shared.register(
    0,
    { kind: "file", ino: 1, nlink: 1, size: 4, ...statTimes(1) },
    new Uint8Array([65, 66, 67, 68]),
  );
  const slot = shared.fileSlot(0);
  const lockWord = slot * SLOT_WORDS + 8;
  const stop = () => {
    revokeFilesystem(identity);
    assertFilesystemStopped(auditFilesystem(identity), "stop");
    reapFilesystem(identity);
  };
  return { identity, shared, state, slot, lockWord, stop };
}

test("stop observer accepts a revoked late admission that aborts without storage access", () => {
  const fixture = stopObserverFixture();
  fixture.stop();
  let admissions = 0;
  const shared = fixture.state(() => {
    admissions++;
    expect(auditFilesystem(fixture.identity)).toEqual({
      sections: 1,
      revocation: 2,
      fileLocks: 0,
      globalLock: false,
    });
    assertFilesystemQuiet(fixture.identity, "late abort");
    return isRevoked(fixture.identity);
  });
  const bytes = new Uint8Array(4);
  expect(() =>
    shared.directRead(
      fixture.slot,
      0,
      [bytes],
      0,
      () => isRevoked(fixture.identity),
      fixture.identity.owner,
    ),
  ).toThrow(expect.objectContaining({ errno: 11 }));
  expect(admissions).toBe(1);
  expect(Array.from(bytes)).toEqual([0, 0, 0, 0]);
  assertFilesystemStopped(auditFilesystem(fixture.identity), "after abort");
});

test("stop observer accepts an abandoned section after reaping", () => {
  const fixture = stopObserverFixture();
  fixture.stop();
  Atomics.add(new Int32Array(fixture.identity.sections), 0, 1);
  expect(auditFilesystem(fixture.identity)).toEqual({
    sections: 1,
    revocation: 2,
    fileLocks: 0,
    globalLock: false,
  });
  assertFilesystemStopped(auditFilesystem(fixture.identity), "abandoned section");
});

test("stop observer rejects a pre-revocation section still open at stop", () => {
  const fixture = stopObserverFixture();
  Atomics.store(fixture.shared.slots, fixture.lockWord, fixture.identity.owner + 1);
  let stopped = false;
  fixture.shared.onContention = () => {
    stopped = true;
    revokeFilesystem(fixture.identity);
    const snapshot = auditFilesystem(fixture.identity);
    expect(snapshot.revocation).toBe(1);
    expect(snapshot.sections).toBe(1);
    expect(() => assertFilesystemStopped(snapshot, "open section")).toThrow(
      "stopped inside 1 sections",
    );
    Atomics.store(fixture.shared.slots, fixture.lockWord, 0);
  };
  const bytes = new Uint8Array(4);
  expect(() =>
    fixture.shared.directRead(
      fixture.slot,
      0,
      [bytes],
      0,
      () => isRevoked(fixture.identity),
      fixture.identity.owner,
    ),
  ).toThrow(expect.objectContaining({ errno: 11 }));
  expect(stopped).toBe(true);
  expect(Array.from(bytes)).toEqual([0, 0, 0, 0]);
  assertFilesystemStopped(auditFilesystem(fixture.identity), "after open section");
});

test("quiet observer rejects a genuine late read while its dead-owner file lock is held", () => {
  const fixture = stopObserverFixture();
  fixture.stop();
  const shared = fixture.state(() => false);
  let inspected = false;
  class ObservedRead extends Uint8Array {
    override get length(): number {
      inspected = true;
      expect(auditFilesystem(fixture.identity).fileLocks).toBe(1);
      expect(() => assertFilesystemQuiet(fixture.identity, "late read")).toThrow(
        "file locks after stop",
      );
      return super.length;
    }
  }
  const bytes = new ObservedRead(4);
  expect(shared.directRead(fixture.slot, 0, [bytes], 0, () => false, fixture.identity.owner)).toBe(
    4,
  );
  expect(inspected).toBe(true);
  expect(Array.from(bytes)).toEqual([65, 66, 67, 68]);
  assertFilesystemQuiet(fixture.identity, "read released");
});

test("quiet observer rejects a dead-owner global lock inside a late storage body", () => {
  const fixture = stopObserverFixture();
  fixture.stop();
  const shared = fixture.state(() => false);
  shared.mutate(
    new Int32Array(fixture.identity.epoch),
    () => false,
    () => {
      expect(auditFilesystem(fixture.identity).globalLock).toBe(true);
      expect(() => assertFilesystemQuiet(fixture.identity, "late mutation")).toThrow(
        "global lock after stop",
      );
    },
  );
  assertFilesystemQuiet(fixture.identity, "mutation released");
});

test("stop and quiet observers require revocation and ignore other owners' locks", () => {
  const fixture = stopObserverFixture();
  expect(() => assertFilesystemStopped(auditFilesystem(fixture.identity), "live")).toThrow(
    "unrevoked",
  );
  expect(() => assertFilesystemQuiet(fixture.identity, "live")).toThrow("unrevoked");
  fixture.stop();
  Atomics.store(fixture.shared.slots, fixture.lockWord, fixture.identity.owner + 1);
  Atomics.store(fixture.shared.cells, 1, fixture.identity.owner + 1);
  assertFilesystemStopped(auditFilesystem(fixture.identity), "other owner");
  assertFilesystemQuiet(fixture.identity, "other owner");
  Atomics.store(fixture.shared.slots, fixture.lockWord, fixture.identity.owner);
  expect(() => assertFilesystemStopped(auditFilesystem(fixture.identity), "file lock")).toThrow(
    "dead token holds 1 file locks",
  );
  expect(() => assertFilesystemQuiet(fixture.identity, "fresh file lock")).toThrow(
    "file locks after stop",
  );
  Atomics.store(fixture.shared.slots, fixture.lockWord, 0);
  Atomics.store(fixture.shared.cells, 1, fixture.identity.owner);
  expect(() => assertFilesystemStopped(auditFilesystem(fixture.identity), "global lock")).toThrow(
    "dead token holds the global lock",
  );
  expect(() => assertFilesystemQuiet(fixture.identity, "fresh global lock")).toThrow(
    "global lock after stop",
  );
  Atomics.store(fixture.shared.cells, 1, 0);
  const revocation = new Int32Array(fixture.identity.revocations[0]!);
  Atomics.store(revocation, 0, 0);
  expect(() => assertFilesystemQuiet(fixture.identity, "lost revocation")).toThrow("unrevoked");
  Atomics.store(revocation, 0, 1);
});
