import { afterEach, expect, test } from "bun:test";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { createBrowserWorkspacesApi } from "../workspaces.js";
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js";
import { memoryWorkspaces } from "./fixtures/workspace-memory.js";

/*
 * Each case holds one step of open() and aborts inside it. The open must reject with EINTR while
 * the step is still held (a regression hangs here until the test times out) and leave no lease.
 */

const openRoot = VfsEngine.prototype.openRoot;

afterEach(() => {
  VfsEngine.prototype.openRoot = openRoot;
});

async function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => new Error("Expected rejection"),
    (error: unknown) => error,
  );
}

function expectEintr(error: unknown): void {
  expect(error).toBeInstanceOf(VfsErrnoError);
  expect<number>((error as VfsErrnoError).errno).toBe(Errno.EINTR);
}

test("an open aborted during its catalog read rejects without waiting for the read", async () => {
  const reading = Promise.withResolvers<void>();
  const readGate = Promise.withResolvers<void>();
  let holdReads = false;
  const env = memoryWorkspaces({
    async getRecord() {
      if (!holdReads) return;
      reading.resolve();
      await readGate.promise;
    },
  });
  const { id } = await env.workspaces.create({ name: "catalog" });
  holdReads = true;

  const controller = new AbortController();
  const opening = rejection(env.workspaces.open(id, { signal: controller.signal }));
  await reading.promise;
  controller.abort();
  expectEintr(await opening);

  readGate.resolve();
  expect(env.probe.acquires).toBe(0);
});

test("an open aborted while its lease resolves releases the late lease and never mounts", async () => {
  const leasing = Promise.withResolvers<void>();
  const leaseGate = Promise.withResolvers<void>();
  const released = Promise.withResolvers<string>();
  let mounts = 0;
  VfsEngine.prototype.openRoot = async function (this: VfsEngine, ...args) {
    mounts++;
    return openRoot.apply(this, args);
  };
  const env = memoryWorkspaces({
    async acquired() {
      leasing.resolve();
      await leaseGate.promise;
    },
    released: (volumeId) => released.resolve(volumeId),
  });
  const { id } = await env.workspaces.create({ name: "lease" });

  const controller = new AbortController();
  const opening = rejection(env.workspaces.open(id, { signal: controller.signal }));
  await leasing.promise;
  controller.abort();
  expectEintr(await opening);

  leaseGate.resolve();
  expect(await released.promise).toBe(id);
  expect(env.leased.has(id)).toBe(false);
  expect(mounts).toBe(0);
});

test("an open aborted while mounting closes its late session exactly once", async () => {
  const mounting = Promise.withResolvers<void>();
  const mountGate = Promise.withResolvers<void>();
  let holdMount = true;
  VfsEngine.prototype.openRoot = async function (this: VfsEngine, ...args) {
    if (holdMount) {
      holdMount = false;
      mounting.resolve();
      await mountGate.promise;
    }
    return openRoot.apply(this, args);
  };
  const releases: string[] = [];
  const firstRelease = Promise.withResolvers<void>();
  const env = memoryWorkspaces({
    released(volumeId) {
      releases.push(volumeId);
      firstRelease.resolve();
    },
  });
  const { id } = await env.workspaces.create({ name: "mount" });

  const controller = new AbortController();
  const opening = rejection(env.workspaces.open(id, { signal: controller.signal }));
  await mounting.promise;
  controller.abort();
  expectEintr(await opening);

  mountGate.resolve();
  await firstRelease.promise;
  expect(releases).toEqual([id]);
  expect(env.leased.has(id)).toBe(false);

  const session = await env.workspaces.open(id);
  await session.close();
  expect(releases).toEqual([id, id]);
});

test("an open aborted while queued for the workspace lock withdraws its lock request", async () => {
  const storage = installFakeBrowserStorage();
  try {
    const api = createBrowserWorkspacesApi();
    const { id } = await api.create({ name: "queued" });
    const lock = `waffle-diskfs-lock-${id}`;
    const holder = await api.open(id);

    const queued = storage.locks.nextQueued(lock);
    const controller = new AbortController();
    const waiting = rejection(api.open(id, { onBusy: "wait", signal: controller.signal }));
    await queued;
    controller.abort();
    expectEintr(await waiting);
    expect(storage.locks.waiting(lock)).toBe(0);

    const disksOpened = storage.idb.opened.length;
    await holder.close();
    expect(storage.locks.held(lock)).toBe(false);
    expect(storage.idb.opened.length).toBe(disksOpened);
  } finally {
    storage.restore();
  }
});
