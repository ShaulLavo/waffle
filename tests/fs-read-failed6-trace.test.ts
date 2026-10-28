// DIAGNOSTIC fixture for fs-read-failed6-r630: each errno 6 site reaches the trace with its
// state, and the common service record names the site that threw.
import { expect, test } from "bun:test";
import { PersistentBackend } from "../fs/persistent";
import { FilesystemClient } from "../fs/client";
import { FilesystemService } from "../fs/service";
import { DirtyAdmission } from "../fs/dirty-admission";
import { createFilesystemConnection } from "../fs/protocol";
import { nextReservation, storeReservation, type StoredReservation } from "../fs/file-identity";
import {
  snapshotBatch,
  type PersistedIndex,
  type PersistenceBatch,
  type StorageBackend,
} from "../fs/storage";
import { fixturePayloadHooks } from "./fixtures/publication-storage";

interface Failure {
  s: number;
  k: string;
  h?: number;
  origin?: number | null;
  [field: string]: any;
}
const trace = () =>
  (
    globalThis as { __waffleFsTrace?: { dump(): { sequence: number; failures: Failure[] } } }
  ).__waffleFsTrace!.dump();
const since = (start: number) => trace().failures.filter((entry) => entry.s > start);

class Storage implements StorageBackend {
  private reservation?: StoredReservation;
  readonly bytes = new Map([["cold-key", new Uint8Array([1, 2, 3, 4])]]);
  readRange = fixturePayloadHooks(this.bytes).readRange;
  retainPayload = fixturePayloadHooks(this.bytes).retainPayload;
  index: PersistedIndex = {
    version: 1,
    generation: 1,
    root: 1,
    nodes: [
      { ino: 1, kind: "dir", size: 0, mode: 0o700, mtime: 1, children: [["cold", 2]] },
      { ino: 2, kind: "file", size: 4, mode: 0o600, mtime: 1, data: "cold-key" },
    ],
  };
  async reserveIdentity(workspace?: string) {
    const value = nextReservation(this.reservation, workspace);
    this.reservation = storeReservation(value);
    return value;
  }
  async load() {
    return this.index;
  }
  async read(key: string) {
    return this.bytes.get(key)!.slice();
  }
  async persist(input: PersistenceBatch) {
    const batch = snapshotBatch(input);
    for (const [key, bytes] of batch.data) this.bytes.set(key, bytes);
  }
  async flush() {}
  async close() {}
}

async function cold(
  run: (context: {
    backend: PersistentBackend;
    client: FilesystemClient;
    handle: number;
  }) => Promise<void>,
  options: NonNullable<Parameters<typeof PersistentBackend.open>[1]> = { dirtyLimits: false },
) {
  const backend = await PersistentBackend.open(new Storage(), { intervalMs: 0, ...options });
  const service = new FilesystemService(backend);
  const pair = createFilesystemConnection();
  service.connect(pair.server);
  const client = new FilesystemClient(pair.client);
  try {
    const root = await client.asyncCall("preopen", ["/"]);
    const handle: number = (await client.asyncCall("resolve", [root, "cold"])).node;
    client.retain(handle);
    await run({ backend, client, handle });
  } finally {
    client.dispose();
    service.dispose();
    await Promise.allSettled([backend.close()]);
    backend.dispose();
  }
}

const errnoOf = (work: Promise<unknown>) =>
  work.then(
    () => 0,
    (error: { errno?: number }) => error.errno,
  );

test("A staleRevision: utimes on a linked cold file fails a blocking read until a checkpoint", async () => {
  await cold(async ({ backend, client, handle }) => {
    expect(Array.from(await client.asyncCall("read", [handle, 4, 0]))).toEqual([1, 2, 3, 4]);
    // setMtime bumps the slot revision without loading bytes; the retained baseline stays behind.
    await client.asyncCall("setMtime", [handle, 123456]);
    const start = trace().sequence;
    expect(await errnoOf(client.asyncCall("read", [handle, 4, 0]))).toBe(6);
    const [cause, service, client6] = since(start);
    expect(cause).toMatchObject({ k: "persistentA", sub: "staleRevision", h: handle });
    expect(cause).toMatchObject({ retained: 1, current: 2, hasFile: true, linked: true });
    expect(cause).toMatchObject({ committedKey: true, memfs: false, detached: false });
    // Paths are resolved only while failures are still printed in full.
    expect(["/cold", null]).toContain(cause!.path);
    expect(cause!.slot).toMatchObject({ resident: false, handleMatch: true, unlinked: 0 });
    expect(cause!.history).toContainEqual(
      expect.objectContaining({ k: "coldOp", op: "setMtime", rev: 2 }),
    );
    expect(service).toMatchObject({
      k: "serviceFailed6",
      op: "read",
      stage: "prepare",
      origin: cause!.s,
      h: handle,
    });
    expect(client6).toMatchObject({ k: "clientFailed6", state: "Failed" });
    // The window closes once a checkpoint records the metadata-only revision.
    await backend.checkpoint(true);
    expect(Array.from(await client.asyncCall("read", [handle, 4, 0]))).toEqual([1, 2, 3, 4]);
  });
});

test("A staleRevision via a retained-baseline transition is recorded in the handle history", async () => {
  await cold(async ({ client, handle, backend }) => {
    expect(Array.from(await client.asyncCall("read", [handle, 4, 0]))).toEqual([1, 2, 3, 4]);
    // Branch coverage only: the baseline moves ahead of the slot instead of behind it.
    const internals = backend as unknown as { revisions: Map<number, number> };
    internals.revisions.set(handle, 7);
    const start = trace().sequence;
    expect(await errnoOf(client.asyncCall("read", [handle, 4, 0]))).toBe(6);
    const [cause] = since(start);
    expect(cause).toMatchObject({
      k: "persistentA",
      sub: "staleRevision",
      retained: 7,
      current: 1,
    });
    expect(cause!.history.at(-2)).toMatchObject({ k: "retainedSet", v: 7, prev: 1 });
  });
});

test("A noKey: a cold file without a retained payload key is named as such", async () => {
  await cold(async ({ backend, client, handle }) => {
    expect(Array.from(await client.asyncCall("read", [handle, 4, 0]))).toEqual([1, 2, 3, 4]);
    // Branch coverage only: no natural route to this state is claimed here.
    (backend as unknown as { committedKeys: Map<number, string> }).committedKeys.delete(2);
    const start = trace().sequence;
    expect(await errnoOf(client.asyncCall("read", [handle, 4, 0]))).toBe(6);
    const [cause, service] = since(start);
    expect(cause).toMatchObject({ k: "persistentA", sub: "noKey", committedKey: false, key: true });
    expect(service).toMatchObject({ k: "serviceFailed6", origin: cause!.s });
  });
});

test("B: a MemFS-held node whose slot is not resident is named with its backing", async () => {
  await cold(async ({ backend, client, handle }) => {
    expect(Array.from(await client.asyncCall("read", [handle, 4, 0]))).toEqual([1, 2, 3, 4]);
    // Branch coverage only: after sync(), register() leaves hasFile true, so the
    // non-cold backing below needs these stubs. See RESULT.md for the source argument.
    const internals = backend as unknown as { sync(handle: number): void };
    const node = backend.fs.nodeForHandle(handle) as { size?: number; data: Uint8Array };
    internals.sync = () => {};
    node.size = undefined;
    backend.shared.hasFile = () => false;
    const start = trace().sequence;
    expect(await errnoOf(client.asyncCall("read", [handle, 4, 0]))).toBe(6);
    const [cause, service] = since(start);
    expect(cause).toMatchObject({ k: "persistentB", backing: "seed", memfs: true });
    expect(cause!.before).toMatchObject({ resident: false, memfs: true });
    expect(service).toMatchObject({ k: "serviceFailed6", origin: cause!.s });
  });
});

test("dirty permanent rejection at execute reaches the common Failed(6) record", async () => {
  await cold(
    async ({ client, handle }) => {
      await client.asyncCall("resize", [handle, 0, true]);
      const start = trace().sequence;
      expect(await errnoOf(client.asyncCall("write", [handle, 0], new Uint8Array(17)))).toBe(6);
      const [cause, service] = since(start);
      expect(cause).toMatchObject({ k: "dirtyPermanent", site: "reject", permanent: true });
      expect(service).toMatchObject({
        k: "serviceFailed6",
        op: "write",
        stage: "execute",
        origin: cause!.s,
      });
    },
    { checkpointLimits: { maxBytes: 32, maxMetadataBytes: 65536 } },
  );
});

test("dirty waiter paths: no progress, waiters full and waiter failure are all recorded", async () => {
  await cold(
    async ({ backend }) => {
      const start = trace().sequence;
      const change = backend.shared.dirtyAdmission.change;
      expect(await errnoOf(backend.waitForDirtyCapacity(change, () => false))).toBe(6);
      expect(since(start)[0]).toMatchObject({
        k: "dirtyPermanent",
        site: "noProgress",
        permanent: true,
      });
    },
    { checkpointLimits: { maxBytes: 32, maxMetadataBytes: 65536 } },
  );
  const admission = new DirtyAdmission(new SharedArrayBuffer(512));
  admission.configure(
    { maxWaiters: 1 },
    { maxBytes: 32, maxMetadataBytes: 65536, maxOperations: 4 },
    0,
  );
  const start = trace().sequence;
  const failure: { error?: unknown } = {};
  const first = errnoOf(
    admission.wait(
      admission.change,
      () => false,
      () => failure.error,
    ),
  );
  expect(
    await errnoOf(
      admission.wait(
        admission.change,
        () => false,
        () => undefined,
      ),
    ),
  ).toBe(6);
  failure.error = Object.assign(new Error("checkpoint failed"), { errno: 6 });
  await first;
  expect(since(start).map(({ k, site }) => [k, site])).toEqual([
    ["dirtyPermanent", "waitersFull"],
    ["dirtyWaiterFailed", "waiterFailure"],
  ]);
});
