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

/**
 * Abort `controller` `depth` microtasks after the first listener removal once armed: depth 0
 * fires inside the race's settle handler, just after it stops listening and before open()
 * resumes, and each further depth lands one continuation later.
 */
function abortAfterListenerRemoval(controller: AbortController, depth: number): () => void {
  const signal = controller.signal;
  const remove = signal.removeEventListener.bind(signal);
  let armed = false;
  const fire = (left: number): void => {
    if (left === 0) controller.abort();
    else queueMicrotask(() => fire(left - 1));
  };
  signal.removeEventListener = (...args: Parameters<AbortSignal["removeEventListener"]>) => {
    remove(...args);
    if (!armed) return;
    armed = false;
    fire(depth);
  };
  return () => {
    armed = true;
  };
}

/** Arm `arm` as soon as the next mount's root opens, the last step before the mount race ends. */
function armWhenMounted(arm: () => void): void {
  VfsEngine.prototype.openRoot = async function (this: VfsEngine, ...args) {
    const root = await openRoot.apply(this, args);
    VfsEngine.prototype.openRoot = openRoot;
    arm();
    return root;
  };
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

  // Barrier: a second open reads the catalog after the aborted one's read settles and
  // continues, so a lease leaked by the aborted open would show up as a second acquire or EBUSY.
  holdReads = false;
  readGate.resolve();
  const session = await env.workspaces.open(id);
  await session.close();
  expect(env.probe.acquires).toBe(1);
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

test("an abort that lands as the mount race settles closes the session instead of returning it", async () => {
  // Depths 0 and 1 land before open() returns; depth 2 lands after it fulfilled.
  for (const depth of [0, 1]) {
    const releases: string[] = [];
    const released = Promise.withResolvers<void>();
    const env = memoryWorkspaces({
      released(volumeId) {
        releases.push(volumeId);
        released.resolve();
      },
    });
    const { id } = await env.workspaces.create({ name: `race-${depth}` });
    const controller = new AbortController();
    armWhenMounted(abortAfterListenerRemoval(controller, depth));
    expectEintr(await rejection(env.workspaces.open(id, { signal: controller.signal })));
    await released.promise;
    expect(releases).toEqual([id]);
    expect(env.leased.has(id)).toBe(false);
  }

  const env = memoryWorkspaces();
  const { id } = await env.workspaces.create({ name: "race-after" });
  const controller = new AbortController();
  armWhenMounted(abortAfterListenerRemoval(controller, 2));
  const session = await env.workspaces.open(id, { signal: controller.signal });
  expect(controller.signal.aborted).toBe(true);
  expect(env.leased.has(id)).toBe(true);
  await session.close();
  expect(env.leased.has(id)).toBe(false);
});

test("the browser API closes a session the abort reached before its own return", async () => {
  const storage = installFakeBrowserStorage();
  try {
    const api = createBrowserWorkspacesApi();
    // Depth 2 lands after the core open returned but before the browser wrapper resumes.
    for (const depth of [0, 1, 2]) {
      const { id } = await api.create({ name: `browser-race-${depth}` });
      const lock = `waffle-diskfs-lock-${id}`;
      const controller = new AbortController();
      armWhenMounted(abortAfterListenerRemoval(controller, depth));
      expectEintr(await rejection(api.open(id, { signal: controller.signal })));
      // The workspace is free again: a fail-fast open succeeds.
      const session = await api.open(id);
      expect(storage.locks.held(lock)).toBe(true);
      await session.close();
    }
  } finally {
    storage.restore();
  }
});

test("an abort queued as the lease resolves rejects without waiting for the release", async () => {
  const releaseGate = Promise.withResolvers<void>();
  const releaseStarted = Promise.withResolvers<void>();
  let releases = 0;
  const controller = new AbortController();
  const arm = abortAfterListenerRemoval(controller, 0);
  const env = memoryWorkspaces({
    // The next listener removal is the lease race's: abort just after it stops listening.
    acquired: async () => arm(),
    async releasing() {
      releases++;
      releaseStarted.resolve();
      await releaseGate.promise;
    },
  });
  const { id } = await env.workspaces.create({ name: "pre-mount" });

  let mounts = 0;
  VfsEngine.prototype.openRoot = async function (this: VfsEngine, ...args) {
    mounts++;
    return openRoot.apply(this, args);
  };
  expectEintr(await rejection(env.workspaces.open(id, { signal: controller.signal })));
  await releaseStarted.promise;
  expect(releases).toBe(1);
  expect(mounts).toBe(0);

  // A failed release stays inside open(): the caller already has its EINTR.
  releaseGate.reject(new Error("release failed"));
  await releaseGate.promise.catch(() => undefined);
  expect(releases).toBe(1);
});
