import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import {
  createWorkspacesApi,
  type AcquiredVolumeLease,
  type WorkspaceCatalogStore,
  type WorkspaceOpenOptions,
} from "../vfs/public/workspaces.js";
import { createBrowserWorkspacesApi, type WorkspaceSession } from "../workspaces.js";
import { FakeLocks, installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js";
import { memoryWorkspaces } from "./fixtures/workspace-memory.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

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
 * Once armed, abort `controller` `delay` microtasks after the next listener removal from its
 * signal, or from a signal open() derived from it with `AbortSignal.any`, which is a race inside
 * open() settling. `record` runs just before the abort, so a test can see whether open() had
 * already settled. Sweeping `delay` walks the abort across settlement. `restore` undoes the hooks.
 */
function abortAfterListenerRemoval(
  controller: AbortController,
  delay: number,
  record: () => void,
): { readonly arm: () => void; readonly fired: Promise<void>; readonly restore: () => void } {
  const signal = controller.signal;
  const watched = new Set<AbortSignal>([signal]);
  const any = AbortSignal.any.bind(AbortSignal);
  const remove = AbortSignal.prototype.removeEventListener;
  const fired = Promise.withResolvers<void>();
  let armed = false;
  const fire = (left: number): void => {
    if (left > 0) {
      queueMicrotask(() => fire(left - 1));
      return;
    }
    record();
    controller.abort();
    fired.resolve();
  };
  AbortSignal.any = (signals: Iterable<AbortSignal>): AbortSignal => {
    const list = Array.from(signals);
    const derived = any(list);
    if (list.includes(signal)) watched.add(derived);
    return derived;
  };
  AbortSignal.prototype.removeEventListener = function (
    this: AbortSignal,
    ...args: Parameters<AbortSignal["removeEventListener"]>
  ) {
    remove.apply(this, args);
    if (!armed || !watched.has(this)) return;
    armed = false;
    fire(delay);
  };
  return {
    arm: () => {
      armed = true;
    },
    fired: fired.promise,
    restore: () => {
      AbortSignal.any = any;
      AbortSignal.prototype.removeEventListener = remove;
    },
  };
}

type PromiseState = ReturnType<typeof Bun.peek.status>;

/** Enough delays to carry the abort from before open() settles to after it. */
const ABORT_DELAYS = Array.from({ length: 24 }, (_, delay) => delay);

/**
 * Open with an abort placed `delay` microtasks after the race `armOn` arms, and report the open's
 * state when the abort fired with what the caller finally got.
 */
async function openAcrossAbort(
  open: (signal: AbortSignal) => Promise<WorkspaceSession>,
  delay: number,
  armOn: (arm: () => void) => void,
): Promise<{ readonly atAbort: PromiseState; readonly outcome: unknown }> {
  const controller = new AbortController();
  let atAbort: PromiseState = "pending";
  let opening: Promise<WorkspaceSession> | undefined;
  // The abort fires microtasks after open() starts, so `opening` is assigned by then.
  const abort = abortAfterListenerRemoval(controller, delay, () => {
    atAbort = Bun.peek.status(opening!);
  });
  try {
    armOn(abort.arm);
    opening = open(controller.signal);
    const outcome = await opening.then(
      (session) => session,
      (error: unknown) => error,
    );
    await abort.fired;
    return { atAbort, outcome };
  } finally {
    abort.restore();
  }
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

    const queued = storage.locks.whenQueued(lock);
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

test("an abort before open() settles always wins, and one after leaves the session", async () => {
  const seen = new Set<PromiseState>();
  for (const delay of ABORT_DELAYS) {
    const released = Promise.withResolvers<void>();
    const env = memoryWorkspaces({ released: () => released.resolve() });
    const { id } = await env.workspaces.create({ name: `race-${delay}` });
    const { atAbort, outcome } = await openAcrossAbort(
      (signal) => env.workspaces.open(id, { signal }),
      delay,
      armWhenMounted,
    );
    seen.add(atAbort);
    if (atAbort === "pending") {
      expectEintr(outcome);
      await released.promise;
      expect(env.leased.has(id)).toBe(false);
      continue;
    }
    expect(atAbort).toBe("fulfilled");
    expect(env.leased.has(id)).toBe(true);
    await (outcome as WorkspaceSession).close();
  }
  expect(Array.from(seen).toSorted()).toEqual(["fulfilled", "pending"]);
});

test.each([
  ["a missing record", "ENOENT", undefined],
  ["a failed catalog read", "EIO", new VfsErrnoError(Errno.EIO, "catalog read failed")],
] as const)("an abort before open() settles beats %s", async (_label, errno, readError) => {
  const seen = new Set<PromiseState>();
  for (const delay of ABORT_DELAYS) {
    let failReads = false;
    const env = memoryWorkspaces({
      async getRecord() {
        if (failReads && readError) throw readError;
      },
    });
    const { id } = await env.workspaces.create({ name: `fail-${delay}` });
    failReads = true;
    const target = readError ? id : "00000000-0000-4000-8000-ffffffffffff";
    const { atAbort, outcome } = await openAcrossAbort(
      (signal) => env.workspaces.open(target, { signal }),
      delay,
      (arm) => arm(),
    );
    seen.add(atAbort);
    expect(outcome).toBeInstanceOf(VfsErrnoError);
    const expected = atAbort === "pending" ? Errno.EINTR : Errno[errno];
    expect<number>((outcome as VfsErrnoError).errno).toBe(expected);
    expect(env.probe.acquires).toBe(0);
  }
  expect(Array.from(seen).toSorted()).toEqual(["pending", "rejected"]);
});

type BrowserApi = ReturnType<typeof createBrowserWorkspacesApi>;
type FakeStorage = ReturnType<typeof installFakeBrowserStorage>;

/**
 * Open a fresh browser workspace with the abort placed `delay` microtasks into the mount race's
 * settlement. Whoever wins, the workspace must not be stranded: a session the caller got is
 * live, and after EINTR the lock frees and a fail-fast open succeeds.
 */
async function browserOpenAcrossAbort(
  storage: FakeStorage,
  api: BrowserApi,
  delay: number,
  options: (signal: AbortSignal) => WorkspaceOpenOptions,
): Promise<PromiseState> {
  const { id } = await api.create({ name: `browser-race-${delay}` });
  const lock = `waffle-diskfs-lock-${id}`;
  const { atAbort, outcome } = await openAcrossAbort(
    (signal) => api.open(id, options(signal)),
    delay,
    armWhenMounted,
  );
  if (atAbort !== "pending") {
    expect(atAbort).toBe("fulfilled");
    expect(storage.locks.held(lock)).toBe(true);
    await (outcome as WorkspaceSession).close();
    return atAbort;
  }
  expectEintr(outcome);
  // The abandoned session closes in the background; once its lock is free, a fail-fast open
  // succeeds. A stranded session never frees it, and the test times out here.
  await storage.locks.whenFree(lock);
  const session = await api.open(id);
  await session.close();
  return atAbort;
}

async function browserSweep(
  options: (signal: AbortSignal) => WorkspaceOpenOptions,
): Promise<readonly PromiseState[]> {
  const storage = installFakeBrowserStorage();
  try {
    const api = createBrowserWorkspacesApi();
    const seen = new Set<PromiseState>();
    for (const delay of ABORT_DELAYS) {
      seen.add(await browserOpenAcrossAbort(storage, api, delay, options));
    }
    return Array.from(seen).toSorted();
  } finally {
    storage.restore();
  }
}

test("the browser API gives way to an abort before it settles and frees the workspace", async () => {
  expect(await browserSweep((signal) => ({ signal }))).toEqual(["fulfilled", "pending"]);
});

test("browser takeover settings are read before the open, so an abort never strands it", async () => {
  let reads = 0;
  const seen = await browserSweep((signal) => ({
    signal,
    // Reading this after the abort would throw while the core session holds the lock.
    get onReleaseRequest() {
      reads++;
      signal.throwIfAborted();
      return undefined;
    },
  }));
  expect(seen).toEqual(["fulfilled", "pending"]);
  expect(reads).toBe(ABORT_DELAYS.length);
});

test("a failed browser takeover setup closes the session it was given", async () => {
  const storage = installFakeBrowserStorage();
  const addListener = BroadcastChannel.prototype.addEventListener;
  try {
    const api = createBrowserWorkspacesApi();
    const { id } = await api.create({ name: "takeover-setup" });
    const failure = new Error("takeover setup failed");
    BroadcastChannel.prototype.addEventListener = function (this: BroadcastChannel) {
      BroadcastChannel.prototype.addEventListener = addListener;
      throw failure;
    };
    expect(await rejection(api.open(id))).toBe(failure);
    // A stranded session never frees the lock, and the test times out here.
    await storage.locks.whenFree(`waffle-diskfs-lock-${id}`);
    const session = await api.open(id);
    await session.close();
  } finally {
    BroadcastChannel.prototype.addEventListener = addListener;
    storage.restore();
  }
});

/** Options whose every read is counted, and whose `signal` getter throws when `failSignal`. */
function countedOptions(reads: Map<string, number>, failSignal: boolean): WorkspaceOpenOptions {
  const count = (key: string): void => {
    reads.set(key, (reads.get(key) ?? 0) + 1);
  };
  return {
    get writable() {
      count("writable");
      return true;
    },
    get onBusy() {
      count("onBusy");
      return "error" as const;
    },
    get releaseTimeoutMs() {
      count("releaseTimeoutMs");
      return 1_000;
    },
    get onReleaseRequest() {
      count("onReleaseRequest");
      return undefined;
    },
    get signal() {
      count("signal");
      if (failSignal) throw new Error("signal getter failed");
      return undefined;
    },
  };
}

async function expectOptionContract(api: { open: BrowserApi["open"] }, id: string): Promise<void> {
  const reads = new Map<string, number>();
  const session = await api.open(id, countedOptions(reads, false));
  await session.close();
  expect(Array.from(reads.values()).every((count) => count === 1)).toBe(true);
  expect(reads.size).toBe(5);

  let opening: Promise<WorkspaceSession> | undefined;
  expect(() => {
    opening = api.open(id, countedOptions(new Map(), true));
  }).not.toThrow();
  const error = await rejection(opening!);
  expect((error as Error).message).toBe("signal getter failed");
}

test("open() reads each option once and rejects, never throws, when reading one fails", async () => {
  const env = memoryWorkspaces();
  const { id } = await env.workspaces.create({ name: "options" });
  await expectOptionContract(env.workspaces, id);
  expect(env.leased.size).toBe(0);

  const storage = installFakeBrowserStorage();
  try {
    const api = createBrowserWorkspacesApi();
    const created = await api.create({ name: "browser-options" });
    await expectOptionContract(api, created.id);
  } finally {
    storage.restore();
  }
});

test("the browser API gives way to an abort before a missing workspace settles", async () => {
  const storage = installFakeBrowserStorage();
  try {
    const api = createBrowserWorkspacesApi();
    const seen = new Set<PromiseState>();
    for (const delay of ABORT_DELAYS) {
      const { atAbort, outcome } = await openAcrossAbort(
        (signal) => api.open("00000000-0000-4000-8000-ffffffffffff", { signal }),
        delay,
        (arm) => arm(),
      );
      seen.add(atAbort);
      const expected = atAbort === "pending" ? Errno.EINTR : Errno.ENOENT;
      expect(outcome).toBeInstanceOf(VfsErrnoError);
      expect<number>((outcome as VfsErrnoError).errno).toBe(expected);
    }
    expect(Array.from(seen).toSorted()).toEqual(["pending", "rejected"]);
  } finally {
    storage.restore();
  }
});

test("an abort queued as the lease resolves rejects without waiting for the release", async () => {
  const releaseGate = Promise.withResolvers<void>();
  const releaseStarted = Promise.withResolvers<void>();
  let releases = 0;
  const controller = new AbortController();
  const { arm } = abortAfterListenerRemoval(controller, 0, () => undefined);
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

test("FakeLocks.whenFree waits for shared holders too", async () => {
  const locks = new FakeLocks();
  const gate = Promise.withResolvers<void>();
  const holding = locks.request(
    "shared-lock",
    { mode: "shared", ifAvailable: true },
    () => gate.promise,
  );
  const free = locks.whenFree("shared-lock");
  expect(Bun.peek.status(free)).toBe("pending");
  gate.resolve();
  await holding;
  await free;
  expect(Bun.peek.status(locks.whenFree("shared-lock"))).toBe("fulfilled");
});

/** An already-aborted signal and a later option whose getter throws once it sees the abort. */
function abortedWithThrowingGetter(): WorkspaceOpenOptions {
  const controller = new AbortController();
  controller.abort();
  const signal = controller.signal;
  return {
    signal,
    get releaseTimeoutMs() {
      signal.throwIfAborted();
      return 1_000;
    },
  };
}

test("an abort that already fired wins over an option getter that throws", async () => {
  const env = memoryWorkspaces();
  const { id } = await env.workspaces.create({ name: "aborted-getter" });
  expectEintr(await rejection(env.workspaces.open(id, abortedWithThrowingGetter())));
  expect(env.probe.acquires).toBe(0);

  const storage = installFakeBrowserStorage();
  try {
    const api = createBrowserWorkspacesApi();
    const created = await api.create({ name: "browser-aborted-getter" });
    expectEintr(await rejection(api.open(created.id, abortedWithThrowingGetter())));
    expect(storage.locks.held(`waffle-diskfs-lock-${created.id}`)).toBe(false);
  } finally {
    storage.restore();
  }
});

test("takeover setup that fails after its channel opens closes the channel", async () => {
  const storage = installFakeBrowserStorage();
  const randomUUID = crypto.randomUUID;
  const channelName = "takeover-setup-channel";
  try {
    const api = createBrowserWorkspacesApi({ channelName });
    const { id } = await api.create({ name: "takeover-uuid" });
    const openChannels = (): number => storage.channels.get(channelName)?.size ?? 0;
    const before = openChannels();
    const failure = new Error("randomUUID failed");
    // The owner id is the first random id the open asks for, after the channel subscribed.
    crypto.randomUUID = () => {
      crypto.randomUUID = randomUUID;
      throw failure;
    };
    expect(await rejection(api.open(id))).toBe(failure);
    expect(openChannels()).toBe(before);
    await storage.locks.whenFree(`waffle-diskfs-lock-${id}`);
  } finally {
    crypto.randomUUID = randomUUID;
    storage.restore();
  }
});

/** Collect unhandled rejections while `body` runs and for a macrotask after it. */
async function unhandledDuring(body: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await body();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  return unhandled;
}

/** A catalog read held at `gate`, reporting through `reading` when it starts. */
function heldCatalog() {
  const reading = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let hold = false;
  const env = memoryWorkspaces({
    async getRecord() {
      if (!hold) return;
      reading.resolve();
      await gate.promise;
    },
  });
  return { env, reading: reading.promise, gate, holdReads: () => (hold = true) };
}

test("an abort hidden from later listeners by stopImmediatePropagation still rejects at once", async () => {
  const catalog = heldCatalog();
  const { id } = await catalog.env.workspaces.create({ name: "hidden-abort" });
  catalog.holdReads();
  const controller = new AbortController();
  controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
  const opening = rejection(catalog.env.workspaces.open(id, { signal: controller.signal }));
  await catalog.reading;
  controller.abort();
  // A regression waits for the held read, which only the barrier below releases.
  expectEintr(await opening);
  catalog.gate.resolve();
  const session = await catalog.env.workspaces.open(id);
  await session.close();
  expect(catalog.env.probe.acquires).toBe(1);
});

test("a synthetic abort event on a signal that has not aborted never cancels the open", async () => {
  const catalog = heldCatalog();
  const { id } = await catalog.env.workspaces.create({ name: "synthetic-abort" });
  catalog.holdReads();
  const controller = new AbortController();
  const opening = catalog.env.workspaces.open(id, { signal: controller.signal });
  await catalog.reading;
  controller.signal.dispatchEvent(new Event("abort"));
  catalog.gate.resolve();
  const session = await opening;
  expect(controller.signal.aborted).toBe(false);
  await session.close();
});

test("a signal that is not an AbortSignal rejects with a TypeError and nothing else", async () => {
  const catalog = heldCatalog();
  const { id } = await catalog.env.workspaces.create({ name: "bad-signal" });
  catalog.holdReads();
  const unhandled = await unhandledDuring(async () => {
    const options = { signal: 1 } as unknown as WorkspaceOpenOptions;
    const error = await rejection(catalog.env.workspaces.open(id, options));
    expect(error).toBeInstanceOf(TypeError);
    // Let any read the open started finish, so a late handler on the bad signal would run.
    catalog.gate.resolve();
    const session = await catalog.env.workspaces.open(id);
    await session.close();
  });
  expect(unhandled).toEqual([]);
  expect(catalog.env.probe.acquires).toBe(1);
});

test("the browser API rejects a signal that is not an AbortSignal with only a TypeError", async () => {
  const storage = installFakeBrowserStorage();
  try {
    const api = createBrowserWorkspacesApi();
    const { id } = await api.create({ name: "browser-bad-signal" });
    const unhandled = await unhandledDuring(async () => {
      const options = { signal: 1 } as unknown as WorkspaceOpenOptions;
      expect(await rejection(api.open(id, options))).toBeInstanceOf(TypeError);
      // A fail-fast open succeeds only once anything the rejected open started has let go.
      await storage.locks.whenFree(`waffle-diskfs-lock-${id}`);
      const session = await api.open(id);
      await session.close();
    });
    expect(unhandled).toEqual([]);
  } finally {
    storage.restore();
  }
});

test("a late lease whose release throws synchronously after EINTR stays contained", async () => {
  const info = await memoryWorkspaces().workspaces.create({ name: "throwing-release" });
  const acquiring = Promise.withResolvers<void>();
  const late = Promise.withResolvers<AcquiredVolumeLease>();
  let releases = 0;
  const api = createWorkspacesApi({
    catalog: { getRecord: async () => info } as unknown as WorkspaceCatalogStore,
    leaseProvider: {
      acquire() {
        acquiring.resolve();
        return late.promise;
      },
    },
  });
  const unhandled = await unhandledDuring(async () => {
    const controller = new AbortController();
    const opening = rejection(api.open(info.id, { signal: controller.signal }));
    await acquiring.promise;
    controller.abort();
    expectEintr(await opening);
    late.resolve({
      volumeId: info.id,
      driver: undefined as unknown as AcquiredVolumeLease["driver"],
      releaseLease() {
        releases++;
        throw new Error("release failed synchronously");
      },
    });
    await late.promise;
  });
  expect(releases).toBe(1);
  expect(unhandled).toEqual([]);
});

test("the exported singleton rejects, never throws, when it cannot be built", async () => {
  const script = fileURLToPath(new URL("./fixtures/workspace-singleton-init.ts", import.meta.url));
  const probe = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit" });
  const output = await new Response(probe.stdout).text();
  expect(await probe.exited).toBe(0);
  expect(JSON.parse(output)).toEqual({ outcome: "rejected with the channel error" });
});
