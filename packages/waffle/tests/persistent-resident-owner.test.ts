import { residentMemory } from "./fixtures/resident-memory";
import { storedTimes } from "../testing/fixtures/file-times";
import { fixturePayloadHooks } from "./fixtures/publication-storage";
import { nextReservation } from "../fs/storage/file-identity";
import { INDEXEDDB_FORMAT } from "../fs/vfs-format.js";
import { expect, spyOn, test } from "bun:test";
import { FilesystemClient } from "../fs/client";
import { PersistentBackend } from "../fs/persistent";
import { FilesystemService } from "../fs/service";
import { createFilesystemConnection, isRevoked, revokeFilesystem } from "../fs/protocol";
import type { PublicationLimits } from "../fs/publication-internal";

const limits: PublicationLimits = {
  sessions: 16,
  operations: 16,
  inputBytes: 64,
  argumentBytes: 512,
  effectBytes: 4096,
  effects: 16,
  resultBytes: 256,
  logRecords: 8,
  logBytes: 32768,
  pins: 2,
  pinBytes: 256,
};
async function fixture(kind: "read" | "flush") {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let armed = false;
  const payloadHooks = fixturePayloadHooks(new Map([["payload", new Uint8Array([1, 2, 3, 4])]]));
  const reads: { full: number; ranges: { offset: number; length: number }[] } = {
    full: 0,
    ranges: [],
  };
  const backend = await PersistentBackend.open(
    {
      ...payloadHooks,
      async readRange(key, range) {
        reads.ranges.push({ offset: range.offset, length: range.length });
        if (kind === "read") {
          started.resolve();
          await release.promise;
        }
        return payloadHooks.readRange(key, range);
      },
      async reserveIdentity() {
        return nextReservation(undefined);
      },
      async load() {
        return {
          version: 1,
          generation: 1,
          root: 10,
          nodes: [
            {
              ino: 10,
              kind: "dir",
              mode: 0o700,
              size: 0,
              ...storedTimes(1),
              children: [["file", 11]],
            },
            { ino: 11, kind: "file", mode: 0o400, size: 4, ...storedTimes(1), data: "payload" },
          ],
        };
      },
      async read() {
        reads.full++;
        if (kind === "read") {
          started.resolve();
          await release.promise;
        }
        return new Uint8Array([1, 2, 3, 4]);
      },
      async persist() {},
      async flush() {
        if (armed && kind === "flush") {
          started.resolve();
          await release.promise;
        }
      },
      async close() {},
    },
    { intervalMs: 0 },
  );
  armed = true;
  const service = new FilesystemService(backend);
  const connection = createFilesystemConnection(undefined, { limits, observe: true });
  service.connect(connection.server);
  const client = new FilesystemClient(connection.client);
  const root: number = await client.asyncCall("preopen", ["/"]);
  const file: { node: number } = await client.asyncCall("resolve", [root, "file"]);
  client.retain(file.node);
  return {
    backend,
    service,
    client,
    handle: file.node,
    reads,
    started: started.promise,
    release: () => release.resolve(),
    close() {
      release.resolve();
      backend.dispose();
      client.dispose();
      service.dispose();
    },
  };
}
async function assertPending(promise: Promise<void>): Promise<void> {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settled).toBe(false);
}

test("owner drain retains a cold preparation after revocation sweeps its actual session", async () => {
  const owned = await fixture("read");
  try {
    const read = owned.client.asyncCall("read", [owned.handle, 4, 0]).catch(() => "cancelled");
    await owned.started;
    expect(owned.reads).toEqual({ full: 0, ranges: [{ offset: 0, length: 4 }] });
    expect(owned.backend.shared.isResident(owned.handle)).toBe(false);
    revokeFilesystem(owned.client.connection);
    owned.service.sweep();
    const draining = owned.service.drainForOwner();
    expect(owned.service.drainForOwner()).toBe(draining);
    await assertPending(draining);
    owned.release();
    await draining;
    expect(await read).toBe("cancelled");
    expect(owned.reads).toEqual({ full: 0, ranges: [{ offset: 0, length: 4 }] });
    expect(owned.backend.shared.isResident(owned.handle)).toBe(false);
    expect(owned.service.resources().clients).toBe(0);
    expect(owned.backend.shared.publication!.stopped).toBe(false);
    await owned.backend.flush();
  } finally {
    owned.close();
  }
});

test("owner drain joins a detached checkpoint and keeps the domain live for final save", async () => {
  const owned = await fixture("flush");
  try {
    const barrier = owned.client.asyncCall("flush", []).catch(() => "cancelled");
    await owned.started;
    const draining = owned.service.drainForOwner();
    await assertPending(draining);
    owned.release();
    await draining;
    await barrier;
    expect(owned.backend.shared.publication!.stopped).toBe(false);
    await owned.backend.flush();
    const offered = createFilesystemConnection();
    expect(() => owned.service.connect(offered.server)).toThrow();
    expect(isRevoked(offered.client)).toBe(true);
    offered.client.port.close();
    expect(owned.service.resources().clients).toBe(0);
  } finally {
    owned.close();
  }
});

import { MemoryBackend } from "../fs/backend";
import { ResidentAuthorityServer, serveResidentAuthority } from "../browser/publication-authority";
import {
  ResidentChannel,
  residentDescriptor,
  acquirePublicationGuard,
  type PublicationGuard,
} from "../fs/publication-attachment";

async function residentServer(guards?: {
  continuity: PublicationGuard;
  bootstrap: PublicationGuard;
}) {
  const backend = new MemoryBackend();
  const service = new FilesystemService(backend);
  const pair = createFilesystemConnection(undefined, { limits, observe: true });
  service.connect(pair.server);
  const root = new FilesystemClient(pair.client);
  const directory: number = await root.asyncCall("preopen", ["/"]);
  const workspace = `owner-drain-${crypto.randomUUID()}`;
  const descriptor = residentDescriptor(
    await root.asyncCall("publicationWorkspace", [
      root.connection.publication!.observer,
      directory,
      workspace,
    ]),
  );
  const authority = service.residentPublication!;
  authority.activate();
  const releases: string[] = [];
  const server = new ResidentAuthorityServer(
    authority,
    guards?.continuity ?? {
      async release() {
        releases.push("continuity");
      },
    },
    guards?.bootstrap ?? {
      async release() {
        releases.push("bootstrap");
      },
    },
  );
  const channel = new ResidentChannel(workspace);
  return {
    backend,
    server,
    authority,
    descriptor,
    channel,
    releases,
    async close() {
      channel.close();
      try {
        await server.stop();
      } finally {
        root.dispose();
        service.dispose();
      }
    },
  };
}

test("persistent server drain refuses a live actual session and memoizes its failure", async () => {
  const owned = await residentServer();
  try {
    await owned.channel.call("open", owned.descriptor);
    const draining = owned.server.drainForOwner();
    await expect(draining).rejects.toMatchObject({ errno: 6 });
    expect(owned.server.drainForOwner()).toBe(draining);
    await expect(owned.server.drainForOwner()).rejects.toMatchObject({ errno: 6 });
    expect(owned.releases).toEqual([]);
    expect(owned.backend.shared.publication!.stopped).toBe(false);
  } finally {
    // This fixture owns a memory server, not native storage or real continuity guards.
    await owned.close();
  }
});

test("persistent server drain keeps authority live until separate finalization", async () => {
  const owned = await residentServer();
  try {
    await owned.server.drainForOwner();
    expect(owned.backend.shared.publication!.stopped).toBe(false);
    expect(owned.releases).toEqual([]);
    const finalizing = owned.server.finishStop();
    expect(owned.server.finishStop()).toBe(finalizing);
    await finalizing;
    expect(owned.backend.shared.publication!.stopped).toBe(true);
    expect(owned.releases).toEqual(["continuity", "bootstrap"]);
  } finally {
    await owned.close();
  }
});

import { createPersistentResidentOwner } from "../browser/persistent-resident-owner";

/** Native API stand-ins exercise the real owner/opener, not browser scheduling. */
function pendingNativeClaim(closeFailure?: { value: unknown }, setupFailure?: Error) {
  const originals = new Map(
    ["location", "navigator", "indexedDB"].map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  const requested = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<never>();
  void pending.promise.catch(() => {});
  let claimSignal: AbortSignal | undefined;
  let closed = 0;
  let released = 0;
  const claimRetired = Promise.withResolvers<void>();
  const transaction = {
    onabort: null as IDBTransaction["onabort"],
    oncomplete: null as IDBTransaction["oncomplete"],
    abort() {},
    objectStore() {
      return {
        get() {
          throw setupFailure;
        },
      };
    },
  } as unknown as IDBTransaction;
  const opened = Promise.withResolvers<void>();
  const database = {
    transaction(_stores: string | string[], mode?: IDBTransactionMode) {
      if (mode === "readonly") {
        const formatTx: Record<string, unknown> = {
          oncomplete: null,
          onabort: null,
          abort() {},
          objectStore: () => ({
            get() {
              const req: Record<string, unknown> = {
                result: INDEXEDDB_FORMAT,
                onsuccess: null,
                onerror: null,
              };
              queueMicrotask(() => {
                (req.onsuccess as (() => void) | null)?.();
                (formatTx.oncomplete as (() => void) | null)?.();
              });
              return req;
            },
          }),
        };
        return formatTx as unknown as IDBTransaction;
      }
      return transaction;
    },
    version: 2,
    objectStoreNames: {
      length: 3,
      contains: (name: string) => ["metadata", "journal", "data"].includes(name),
    },
    close() {
      closed++;
      if (closeFailure) throw closeFailure.value;
    },
  } as unknown as IDBDatabase;
  const opening = { result: database } as IDBOpenDBRequest;
  const locks = {
    query: () => Promise.resolve(undefined),
    request(name: string, options: LockOptions, callback: LockGrantedCallback<unknown>) {
      if (
        name.startsWith("bun-wasm:filesystem:indexeddb-maintenance:") ||
        name.startsWith("bun-wasm:filesystem:indexeddb-arb:")
      )
        return Promise.resolve(callback({ name, mode: "shared" }));
      if (!name.startsWith("bun-wasm:filesystem:indexeddb:"))
        return Promise.resolve(callback({ name, mode: "exclusive" })).then(() => {
          released++;
        });
      claimSignal = options.signal;
      if (setupFailure)
        return Promise.resolve(callback({ name, mode: "exclusive" })).finally(() =>
          claimRetired.resolve(),
        );
      const abort = () => pending.reject(claimSignal?.reason);
      claimSignal?.addEventListener("abort", abort, { once: true });
      requested.resolve();
      return pending.promise.finally(() => claimSignal?.removeEventListener("abort", abort));
    },
  };
  const values = {
    location: { origin: "https://owner-unit.test" },
    navigator: { locks },
    indexedDB: {
      open() {
        opened.resolve();
        return opening;
      },
    },
  };
  for (const [key, value] of Object.entries(values))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const owner = createPersistentResidentOwner(
    {
      kind: "initial-open",
      runtimeLifetime: "unit-lifetime",
      attempt: crypto.randomUUID(),
      selected: {
        origin: values.location.origin,
        name: `unit-pending-${crypto.randomUUID()}`,
        implementation: "indexeddb",
        format: INDEXEDDB_FORMAT,
      },
      publication: { limits },
    },
    new AbortController().signal,
    undefined,
    residentMemory(),
  );
  const readiness = owner.ready.catch((error: unknown) => error);
  return {
    owner,
    readiness,
    requested: requested.promise,
    claimRetired: claimRetired.promise,
    settleTransaction(aborted: boolean) {
      if (aborted) transaction.onabort!(new Event("abort"));
      else transaction.oncomplete!(new Event("complete"));
    },
    opened: opened.promise,
    get released() {
      return released;
    },
    get claimSignal() {
      return claimSignal;
    },
    get closed() {
      return closed;
    },
    async deliver() {
      await opened.promise;
      opening.onsuccess!(new Event("success"));
    },
    fail(error: DOMException) {
      Object.defineProperty(opening, "error", { value: error });
      opening.onerror!(new Event("error"));
    },
    block() {
      opening.onblocked!(Object.assign(new Event("blocked"), { oldVersion: 0, newVersion: null }));
    },
    async close() {
      pending.reject(new DOMException("fixture retirement", "AbortError"));
      await owner.stop().catch(() => {});
      await readiness;
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

test("owner cancellation reaches an ungranted native claim without retiring its live holder stand-in", async () => {
  const owned = pendingNativeClaim();
  const holderAlive = true;
  try {
    await owned.deliver();
    await owned.requested;
    const stopped = owned.owner.stop();
    expect(owned.owner.stop()).toBe(stopped);
    expect(owned.claimSignal?.aborted).toBe(true);
    await stopped;
    expect(holderAlive).toBe(true);
    expect(owned.closed).toBe(1);
    expect(await owned.readiness).toMatchObject({ errno: 11 });
  } finally {
    await owned.close();
  }
});

test("owner joins a physically pending native open after readiness cancellation", async () => {
  const owned = pendingNativeClaim();
  try {
    await owned.opened;
    const stopped = owned.owner.stop();
    expect(await owned.readiness).toMatchObject({ errno: 11 });
    await assertPending(stopped);
    expect(owned.released).toBe(0);
    expect(owned.closed).toBe(0);
    await owned.deliver();
    await stopped;
    expect(owned.closed).toBe(1);
    expect(owned.released).toBe(2);
    expect(owned.claimSignal).toBeUndefined();
  } finally {
    await owned.close();
  }
});

for (const failure of [
  new Error("original late native close failure"),
  undefined,
  null,
  false,
  0,
  "",
])
  test(`owner retains original late native close failure ${String(failure)} and memoized stop with guards`, async () => {
    const owned = pendingNativeClaim({ value: failure });
    try {
      await owned.opened;
      const stopped = owned.owner.stop();
      const failed = stopped.catch((error: unknown) => error);
      await assertPending(stopped);
      await owned.deliver();
      expect(await failed).toBe(failure);
      expect(owned.owner.stop()).toBe(stopped);
      await expect(owned.owner.stop()).rejects.toBe(failure);
      expect(owned.closed).toBe(1);
      expect(owned.released).toBe(0);
    } finally {
      await owned.close();
    }
  });

test("owner joins blocked native request until terminal delivery rather than releasing guards", async () => {
  const owned = pendingNativeClaim();
  try {
    await owned.opened;
    owned.block();
    expect(await owned.readiness).toBeInstanceOf(Error);
    const stopped = owned.owner.stop();
    await assertPending(stopped);
    expect(owned.released).toBe(0);
    await owned.deliver();
    await stopped;
    expect(owned.closed).toBe(1);
    expect(owned.released).toBe(2);
  } finally {
    await owned.close();
  }
});

test("terminal native request error without a delivered DB is not failed cleanup", async () => {
  const owned = pendingNativeClaim();
  const failure = new DOMException("native request failed", "QuotaExceededError");
  try {
    await owned.opened;
    owned.fail(failure);
    expect(await owned.readiness).toBe(failure);
    await owned.owner.stop();
    expect(owned.closed).toBe(0);
    expect(owned.released).toBe(2);
  } finally {
    await owned.close();
  }
});

test("epoch request setup failure retains owner guards until the original transaction retires", async () => {
  const failure = new Error("synchronous owner epoch request setup failure");
  const owned = pendingNativeClaim(undefined, failure);
  let terminal = false;
  try {
    await owned.deliver();
    await owned.claimRetired;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(owned.closed).toBe(0);
    expect(owned.released).toBe(0);
    owned.settleTransaction(true);
    terminal = true;
    expect(await owned.readiness).toBe(failure);
    const stopped = owned.owner.stop();
    expect(owned.owner.stop()).toBe(stopped);
    await stopped;
    expect(owned.closed).toBe(1);
    expect(owned.released).toBe(2);
  } finally {
    if (!terminal) owned.settleTransaction(false);
    await owned.close();
  }
});

function guardEnvironment() {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let queries = 0;
  const failures = new Map<number, unknown>();
  const locks = {
    async request<T>(name: string, options: LockOptions, callback: LockGrantedCallback<T>) {
      return callback({ name, mode: options.mode ?? "exclusive" });
    },
    async query() {
      const index = ++queries;
      if (failures.has(index)) throw failures.get(index);
      return { held: [{ name: "unrelated", mode: "exclusive" }] };
    },
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } });
  return {
    failures,
    get queries() {
      return queries;
    },
    restore() {
      if (original) Object.defineProperty(globalThis, "navigator", original);
      else Reflect.deleteProperty(globalThis, "navigator");
    },
  };
}
function guardFailures(error: unknown, expected: unknown[]): void {
  expect(error).toBeInstanceOf(AggregateError);
  if (!(error instanceof AggregateError)) throw error;
  expect(error.errors).toEqual(expected);
  expect(error.cause).toBe(expected[0]);
}

test("resident final transport attempts both real guards and memoizes their failures", async () => {
  const env = guardEnvironment(),
    first = new Error("continuity"),
    second = new Error("bootstrap");
  const signal = new AbortController().signal;
  const continuity = await acquirePublicationGuard("final", "shared", signal);
  const bootstrap = await acquirePublicationGuard("bootstrap:final", "exclusive", signal);
  const owned = await residentServer({ continuity, bootstrap });
  try {
    env.failures.set(1, first);
    env.failures.set(2, second);
    await owned.server.drainForOwner();
    const closing = owned.server.finishStop();
    guardFailures(await closing.catch((error: unknown) => error), [first, second]);
    expect(owned.server.finishStop()).toBe(closing);
    guardFailures(await closing.catch((error: unknown) => error), [first, second]);
    expect(env.queries).toBe(2);
  } finally {
    await owned.close().catch(() => {});
    env.restore();
  }
});

for (const primary of [undefined, null, false, 0, "", new Error("activate")])
  test(`authority opening preserves ${String(primary)} before both real guard failures`, async () => {
    const env = guardEnvironment(),
      first = new Error("shared guard"),
      second = new Error("bootstrap");
    const owned = await residentServer();
    const activate = spyOn(owned.authority, "activate").mockImplementation(() => {
      throw primary;
    });
    try {
      env.failures.set(2, first);
      env.failures.set(3, second);
      const opening = serveResidentAuthority(owned.authority, new AbortController().signal);
      guardFailures(await opening.catch((error: unknown) => error), [primary, first, second]);
      expect(env.queries).toBe(3);
    } finally {
      activate.mockRestore();
      await owned.close();
      env.restore();
    }
  });

test("authority transition confirmation is one exact failure and bootstrap still releases", async () => {
  const env = guardEnvironment(),
    failure = new Error("exclusive transition");
  const owned = await residentServer();
  try {
    env.failures.set(1, failure);
    const opening = serveResidentAuthority(owned.authority, new AbortController().signal);
    expect(await opening.catch((error: unknown) => error)).toBe(failure);
    expect(env.queries).toBe(2);
  } finally {
    await owned.close();
    env.restore();
  }
});
