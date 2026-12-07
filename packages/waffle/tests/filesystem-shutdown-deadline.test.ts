import { afterEach, expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { FilesystemSection } from "../core/filesystem-section.js";
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js";
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js";
import { createRuntime } from "../index.js";
import { createBrowserWorkspacesApi } from "../workspaces.js";
import { Errno } from "../vfs/errno.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import type { KernelWorkerRequest } from "../vfs/worker/protocol.js";
import { pageReport } from "./fixtures/page-process.js";
import { kernelWorkerClass, type KernelWorkerFake } from "./fixtures/runtime-kernel-worker.js";
import { shutdownDeadlinePagePath } from "./fixtures/shutdown-deadline-page.js";

/** A deadline no other timer in these runtimes uses, so the spy below sees only its own. */
const DEADLINE_MS = 37;
const ownerKey = Symbol.for("waffle.runtime.owner");
const initialGlobals = {
  indexedDB: Object.getOwnPropertyDescriptor(globalThis, "indexedDB"),
  IDBKeyRange: Object.getOwnPropertyDescriptor(globalThis, "IDBKeyRange"),
  navigatorDescriptor: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  navigator: globalThis.navigator,
  navigatorLocks: globalThis.navigator?.locks,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  broadcastAddEventListener: Object.getOwnPropertyDescriptor(
    BroadcastChannel.prototype,
    "addEventListener",
  ),
  broadcastClose: BroadcastChannel.prototype.close,
};
const TEARDOWN_STEP_MS = 1_500;
const resourceRestores: (() => unknown)[] = [];
const globalRestores: (() => void)[] = [];

/** Verify every patched global, storage hook and runtime owner guard returned to its initial state. */
function assertGlobalsRestored(): void {
  expect(Object.getOwnPropertyDescriptor(globalThis, "indexedDB")).toEqual(
    initialGlobals.indexedDB,
  );
  expect(Object.getOwnPropertyDescriptor(globalThis, "IDBKeyRange")).toEqual(
    initialGlobals.IDBKeyRange,
  );
  expect(Object.getOwnPropertyDescriptor(globalThis, "navigator")).toEqual(
    initialGlobals.navigatorDescriptor,
  );
  expect(globalThis.navigator).toBe(initialGlobals.navigator);
  expect(globalThis.navigator?.locks).toBe(initialGlobals.navigatorLocks);
  expect(globalThis.setTimeout).toBe(initialGlobals.setTimeout);
  expect(globalThis.clearTimeout).toBe(initialGlobals.clearTimeout);
  expect(Object.getOwnPropertyDescriptor(BroadcastChannel.prototype, "addEventListener")).toEqual(
    initialGlobals.broadcastAddEventListener,
  );
  expect(BroadcastChannel.prototype.close).toBe(initialGlobals.broadcastClose);
  expect(Reflect.get(globalThis, ownerKey)).toBeUndefined();
}

/** Bound one teardown step with the native timer so a hung disposer never skips outer restores. */
function withTeardownCap(work: Promise<unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = initialGlobals.setTimeout(
      () => reject(new Error(`teardown step exceeded ${TEARDOWN_STEP_MS} ms`)),
      TEARDOWN_STEP_MS,
    );
    work.then(
      () => {
        initialGlobals.clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        initialGlobals.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function runTeardownStep(errors: unknown[], restore: () => unknown): Promise<void> {
  try {
    await withTeardownCap(Promise.resolve().then(restore));
  } catch (error) {
    errors.push(error);
  }
}

function runSyncStep(errors: unknown[], restore: () => void): void {
  try {
    restore();
  } catch (error) {
    errors.push(error);
  }
}

/** Install fake browser storage for one test and register its teardown before any other work runs. */
function useFakeBrowserStorage() {
  const storage = installFakeBrowserStorage();
  globalRestores.push(() => storage.restore());
  return storage;
}

/** Dispose a runtime or standalone filesystem on teardown; only expected failures opt out. */
function trackDispose<T extends { dispose(): Promise<void> }>(
  resource: T,
  options: { readonly allowFailure?: boolean } = {},
): T {
  resourceRestores.push(() =>
    options.allowFailure ? resource.dispose().catch(() => undefined) : resource.dispose(),
  );
  return resource;
}

afterEach(async () => {
  const errors: unknown[] = [];
  try {
    for (const restore of resourceRestores.splice(0).reverse()) {
      await runTeardownStep(errors, restore);
    }
  } finally {
    for (const restore of globalRestores.splice(0).reverse()) {
      runSyncStep(errors, restore);
    }
  }
  runSyncStep(errors, assertGlobalsRestored);
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "teardown failed");
});

/** Record every shutdown deadline armed and cleared while the test runs. */
function watchDeadlines() {
  const armed: unknown[] = [];
  const cleared = new Set<unknown>();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  globalThis.setTimeout = ((handler: () => void, delay?: number, ...rest: unknown[]) => {
    const timer = set(handler, delay, ...rest);
    if (delay === DEADLINE_MS) armed.push(timer);
    return timer;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer?: ReturnType<typeof setTimeout>) => {
    cleared.add(timer);
    clear(timer);
  }) as typeof clearTimeout;
  globalRestores.push(() => {
    globalThis.setTimeout = set;
    globalThis.clearTimeout = clear;
  });
  return { armed, pending: () => armed.filter((timer) => !cleared.has(timer)) };
}

/** A memory runtime over an in-realm kernel; `onDispose` replaces the kernel's own shutdown. */
function deadlineRuntime(onDispose?: (dispose: () => Promise<void>) => Promise<void>) {
  const Kernel = kernelWorkerClass();
  class Shutdown extends Kernel {
    constructor() {
      super();
      const dispose = this.kernel.dispose.bind(this.kernel);
      if (onDispose) this.kernel.dispose = () => onDispose(dispose);
    }
  }
  return trackDispose(
    createRuntime({
      filesystem: { storage: "memory", shutdownTimeoutMs: DEADLINE_MS },
      workers: { fs: () => new Shutdown() as unknown as Worker },
    }),
    { allowFailure: onDispose !== undefined },
  );
}

/** A healthy in-realm kernel that records its shutdown request, its watch reads and its stop. */
function recordingKernel(events: string[]): () => Worker {
  const Kernel = kernelWorkerClass({ onStop: () => events.push("stop") });
  class Recording extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type === "dispose") events.push("shutdown");
      if (message.type === "objectCall" && message.method === "next") events.push("watch read");
      super.postMessage(message);
    }
  }
  return () => new Recording() as unknown as Worker;
}

/** A runtime over a healthy kernel that records its shutdown request and its stop. */
function recordedRuntime(filesystem: { storage?: "memory" | "indexeddb"; name?: string } = {}) {
  const events: string[] = [];
  const runtime = trackDispose(
    createRuntime({
      filesystem: { storage: "memory", ...filesystem, shutdownTimeoutMs: DEADLINE_MS },
      workers: { fs: recordingKernel(events) },
    }),
  );
  return { runtime, events };
}

/** Outlive the deadline: a deadline left armed would fail the kernel by now. */
const pastDeadline = () => Bun.sleep(DEADLINE_MS * 3);

test("a disposal whose kernel answers in time clears its deadline and never reports it", async () => {
  const deadlines = watchDeadlines();
  const runtime = deadlineRuntime();
  await runtime.filesystem.ready();
  await runtime.dispose();
  // Each step that waits on the kernel arms it: the drain, the root lane's release, the shutdown.
  expect(deadlines.armed.length).toBeGreaterThan(0);
  expect(deadlines.pending()).toEqual([]);
  await pastDeadline();
  expect(runtime.filesystem.state.status).toBe("disposed");
  expect(Reflect.get(globalThis, ownerKey)).toBeUndefined();
});

test("a disposal whose final sync fails clears its deadline and reports only the sync", async () => {
  const deadlines = watchDeadlines();
  const syncFailed = new Error("final sync failed");
  const runtime = deadlineRuntime(async (dispose) => {
    await dispose();
    throw syncFailed;
  });
  await runtime.filesystem.ready();
  const error = await runtime.dispose().then(
    () => undefined,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("final sync failed");
  expect(deadlines.pending()).toEqual([]);
  await pastDeadline();
  // The Workers stopped, so the page is free despite the failure.
  expect(Reflect.get(globalThis, ownerKey)).toBeUndefined();
});

test("a construction rolled back after the kernel started leaves no deadline armed", async () => {
  const deadlines = watchDeadlines();
  const failure = new Error("programs unavailable");
  const Kernel = kernelWorkerClass();
  expect(() =>
    createRuntime({
      filesystem: { storage: "memory", shutdownTimeoutMs: DEADLINE_MS },
      workers: { fs: () => new Kernel() as unknown as Worker },
      programs: {
        get onDemand(): never {
          throw failure;
        },
      },
    }),
  ).toThrow(failure);
  await pastDeadline();
  expect(deadlines.pending()).toEqual([]);
  expect(Reflect.get(globalThis, ownerKey)).toBeUndefined();
});

// A timer fires a delay above 2^31 - 1 ms at once: such a wait is refused, not shortened.
test.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, null, "1000"])(
  "shutdownTimeoutMs %p fails EINVAL before any Worker starts",
  (value) => {
    const shutdownTimeoutMs = value as number;
    let started = 0;
    const Kernel = kernelWorkerClass({ onStart: () => started++ });
    expect(() =>
      createRuntime({
        filesystem: { storage: "memory", shutdownTimeoutMs },
        workers: { fs: () => new Kernel() as unknown as Worker },
      }),
    ).toThrow(expect.objectContaining({ errno: Errno.EINVAL }));
    expect(started).toBe(0);
    expect(Reflect.get(globalThis, ownerKey)).toBeUndefined();
  },
);

test("the longest timer delay is a valid shutdownTimeoutMs", async () => {
  const Kernel = kernelWorkerClass();
  const runtime = trackDispose(
    createRuntime({
      filesystem: { storage: "memory", shutdownTimeoutMs: 2 ** 31 - 1 },
      workers: { fs: () => new Kernel() as unknown as Worker },
    }),
  );
  await runtime.filesystem.ready();
  await runtime.dispose();
});

test("an onDispose hook slower than the deadline never spends the healthy kernel's time", async () => {
  const { runtime, events } = recordedRuntime();
  await runtime.filesystem.ready();
  runtime.onDispose(async () => {
    await pastDeadline();
    events.push("hook");
  });
  // The kernel answers every request: disposal succeeds with no loss after the slow hook.
  await runtime.dispose();
  expect(events).toEqual(["hook", "shutdown", "stop"]);
  expect(runtime.filesystem.state.status).toBe("disposed");
});

test("a filesystem section open past the deadline never stops the healthy kernel", async () => {
  const { runtime, events } = recordedRuntime();
  await runtime.filesystem.ready();
  const identity = runtime.filesystem.createIdentity();
  const section = new FilesystemSection(identity);
  runtime.retainConsumer({ filesystem: identity, revoke() {}, async stop() {} });
  section.enter();
  let entered = true;
  const exitSection = () => {
    if (!entered) return;
    entered = false;
    section.exit();
  };
  // Release the section before LIFO teardown awaits `runtime.dispose()`.
  resourceRestores.push(exitSection);
  const disposal = runtime.dispose();
  // Disposal waits on guest code here, with every kernel request answered.
  await pastDeadline();
  events.push("section closed");
  exitSection();
  await disposal;
  expect(events).toEqual(["section closed", "shutdown", "stop"]);
  expect(runtime.filesystem.state.status).toBe("disposed");
});

/** Hold `workspace`'s lock as another tab would, until the test ends. */
async function otherOwnerHolds(workspace: string) {
  const storage = useFakeBrowserStorage();
  const held = Promise.withResolvers<void>();
  const granted = Promise.withResolvers<void>();
  const lock = storage.locks.request(workspaceLockName(workspace), {}, () => {
    granted.resolve();
    return held.promise;
  });
  globalRestores.push(() => held.resolve());
  resourceRestores.push(async () => {
    held.resolve();
    await lock.catch(() => undefined);
  });
  await granted.promise;
  return { release: () => held.resolve() };
}

/** `pending`'s outcome, or `"hung"` once it outlasts many deadlines. */
function outcome(pending: Promise<unknown>): Promise<unknown> {
  return Promise.race([
    pending.then(
      () => "resolved",
      (error: unknown) => error,
    ),
    Bun.sleep(DEADLINE_MS * 20).then(() => "hung"),
  ]);
}

// Disposal first ends every wait only another owner or a change could end; none spends the deadline.
test("an idle watch read never stops the healthy kernel before a slow hook ends", async () => {
  const { runtime, events } = recordedRuntime();
  await runtime.filesystem.ready();
  const root = await runtime.filesystem.root("/");
  const read = root.watch()[Symbol.asyncIterator]().next();
  while (!events.includes("watch read")) await Bun.sleep(1);
  // A later request's answer shows the kernel took up the read, which then parks.
  await runtime.filesystem.stat("/");
  runtime.onDispose(async () => {
    await pastDeadline();
    events.push("hook");
  });
  await runtime.dispose();
  expect(await read).toMatchObject({ done: true });
  expect(events).toEqual(["watch read", "hook", "shutdown", "stop"]);
});

test("a startup waiting on another owner's workspace lock is cancelled, never failed as lost", async () => {
  await otherOwnerHolds("parked");
  const { runtime, events } = recordedRuntime({ storage: "indexeddb", name: "parked" });
  const ready = outcome(runtime.filesystem.ready());
  runtime.onDispose(async () => {
    await pastDeadline();
    events.push("hook");
  });
  expect(await outcome(runtime.dispose())).toBe("resolved");
  expect(await ready).toMatchObject({ errno: Errno.ECANCELED });
  expect(events).toContain("hook");
  expect(Reflect.get(globalThis, ownerKey)).toBeUndefined();
});

test("a kernel that cannot be asked to end its parked waits is failed, and disposal reports it", async () => {
  await otherOwnerHolds("queued");
  let refusing = false;
  const refused: string[] = [];
  const Kernel = kernelWorkerClass();
  class Refusing extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (refusing) {
        refused.push(message.type);
        throw new DOMException("could not clone", "DataCloneError");
      }
      super.postMessage(message);
    }
  }
  const runtime = trackDispose(
    createRuntime({
      filesystem: { storage: "memory", shutdownTimeoutMs: DEADLINE_MS },
      workers: { fs: () => new Refusing() as unknown as Worker },
    }),
    { allowFailure: true },
  );
  await runtime.filesystem.ready();
  // The disk mount waits on the other owner's workspace lock.
  const mount = outcome(
    runtime.mounts.mount({
      at: "/disk",
      type: "diskfs",
      workspace: "queued",
      createMountPoint: true,
    }),
  );
  await Bun.sleep(1);
  // From here on the kernel cannot be sent anything, the request that ends its parked waits first.
  refusing = true;
  const disposal = outcome(runtime.dispose());
  // The other owner never lets go: disposal must not wait for it, and the final sync never ran.
  const loss = await disposal;
  expect(loss).toMatchObject({ code: "OWNER_LOST" });
  expect(String(loss)).toMatch(/writes it had not synced may be lost/);
  expect(refused[0]).toBe("endParkedWaits");
  expect(await mount).toMatchObject({ code: "OWNER_LOST" });
  expect(runtime.filesystem.state).toMatchObject({ status: "disposed" });
  expect(Reflect.get(globalThis, ownerKey)).toBeUndefined();
});

// A file lock wait waits on another holder, not the kernel: disposal fails it EINTR, as Linux does
// for a process being torn down, whether it blocked before disposal or tries to after.
test.each(["before disposal", "from a disposal hook"])(
  "a file lock wait started %s fails EINTR and never stops the healthy kernel",
  async (when) => {
    const { runtime, events } = recordedRuntime();
    await runtime.filesystem.ready();
    const root = await runtime.filesystem.root("/");
    const holder = await root.open("locked", { access: "readwrite", create: true });
    await holder.lock({ style: "flock", type: "exclusive" });
    const waiter = await root.open("locked", { access: "readwrite" });
    const wait = () => outcome(waiter.lock({ style: "flock", type: "exclusive", wait: true }));
    let blocked = when === "before disposal" ? wait() : undefined;
    // A later request's answer shows the kernel took up the lock request.
    await runtime.filesystem.stat("/");
    runtime.onDispose(async () => {
      blocked ??= wait();
      await pastDeadline();
      events.push("hook");
    });
    expect(await outcome(runtime.dispose())).toBe("resolved");
    expect(await blocked).toMatchObject({ errno: Errno.EINTR });
    expect(events).toEqual(["hook", "shutdown", "stop"]);
  },
);

test("an undecided takeover consent is declined at disposal and never spends the deadline", async () => {
  useFakeBrowserStorage();
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "consent" });
  const events: string[] = [];
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<"release">();
  const runtime = trackDispose(
    createRuntime({
      mounts: [{ at: "/", type: "diskfs", workspace: id }],
      filesystem: { shutdownTimeoutMs: DEADLINE_MS },
      workspaceOwnership: {
        // The page never decides while disposal runs; its late answer changes nothing.
        onReleaseRequest: () => {
          asked.resolve();
          return answer.promise;
        },
        releaseTimeoutMs: DEADLINE_MS * 100,
      },
      workers: { fs: recordingKernel(events) },
    }),
  );
  globalRestores.push(() => answer.resolve("release"));
  await runtime.filesystem.ready();
  await runtime.filesystem.writeFile("/kept.txt", "kept");
  const takeover = api.requestTakeover(id);
  await asked.promise;
  expect(await outcome(runtime.dispose())).toBe("resolved");
  expect(events).toEqual(["shutdown", "stop"]);
  answer.resolve("release");
  expect(await takeover).toEqual({ status: "busy", reason: "declined" });
  // The final sync ran: a successor reads what the runtime wrote.
  const openSession = api.open(id, { writable: false });
  let sessionClosed = false;
  const closeSession = async () => {
    if (sessionClosed) return;
    sessionClosed = true;
    const opened = await openSession.catch(() => undefined);
    if (opened) await opened.close();
  };
  resourceRestores.push(closeSession);
  const session = await openSession;
  expect(new TextDecoder().decode((await session.filesystem.readFile("kept.txt")).bytes)).toBe(
    "kept",
  );
  await closeSession();
});

test("fake browser storage and navigator.locks are restored after takeover consent", () => {
  assertGlobalsRestored();
  expect(globalThis.navigator?.locks).toBe(initialGlobals.navigatorLocks);
});

test("a watch first read from a disposal hook ends, never failing on a released handle", async () => {
  const { runtime, events } = recordedRuntime();
  await runtime.filesystem.ready();
  const root = await runtime.filesystem.root("/");
  let read: Promise<unknown> | undefined;
  runtime.onDispose(() => {
    read = root.watch()[Symbol.asyncIterator]().next();
  });
  expect(await outcome(runtime.dispose())).toBe("resolved");
  expect(await read).toEqual({ done: true, value: undefined });
  expect(events).toEqual(["shutdown", "stop"]);
});

test("a watch read again from a disposal hook ends, never failing on its released handle", async () => {
  const { runtime, events } = recordedRuntime();
  await runtime.filesystem.ready();
  const root = await runtime.filesystem.root("/");
  const watch = root.watch()[Symbol.asyncIterator]();
  const batch = watch.next();
  while (!events.includes("watch read")) await Bun.sleep(1);
  await runtime.filesystem.writeFile("/changed.txt", "changed");
  expect(await batch).toMatchObject({ done: false });
  // Watches end in the order they opened, so this later one ending shows the first has ended.
  const later = root.watch()[Symbol.asyncIterator]().next();
  let read: Promise<unknown> | undefined;
  runtime.onDispose(async () => {
    expect(await later).toEqual({ done: true, value: undefined });
    read = watch.next();
  });
  expect(await outcome(runtime.dispose())).toBe("resolved");
  expect(await read).toEqual({ done: true, value: undefined });
  expect(events.filter((event) => event !== "watch read")).toEqual(["shutdown", "stop"]);
});

// A standalone filesystem has no runtime to suspend its guests, so the kernel's own shutdown must
// end a guest wait that only another guest could end, as runtime suspension does.
test("a standalone guest flock parked on a held lock ends at disposal, never spending the deadline", async () => {
  const events: string[] = [];
  const recording = recordingKernel(events);
  let started: KernelWorkerFake | undefined;
  const filesystem = trackDispose(
    new SharedFilesystem({
      storage: "memory",
      shutdownTimeoutMs: DEADLINE_MS,
      worker: () => {
        const worker = recording();
        started = worker as unknown as KernelWorkerFake;
        return worker;
      },
    }),
  );
  await filesystem.ready();
  const guest = new VfsRuntimeClient(filesystem.fork());
  resourceRestores.push(() => guest.dispose());
  // Holder keeps an exclusive flock so only unlock or shutdown interrupt can end the waiter.
  const holderFd = await guest.client.open("/shutdown-lock", { access: "readwrite", create: true });
  const waiterFd = await guest.client.open("/shutdown-lock", { access: "readwrite" });
  await guest.client.flock(holderFd, "exclusive");
  const blocked = outcome(guest.client.flock(waiterFd, "exclusive"));
  await guestRequestClaimed(started!);
  expect(await outcome(filesystem.dispose())).toBe("resolved");
  // Interrupted, the lock fails EINTR, or OWNER_LOST once disposal retired its lane first.
  expect([Errno.EINTR, "OWNER_LOST"] as unknown[]).toContain(failureOf(await blocked));
  expect(events).toEqual(["shutdown", "stop"]);
});

function failureOf(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return error;
  return Reflect.get(error, "errno") ?? Reflect.get(error, "code");
}

/** Wait until the kernel has claimed a guest request; a flock on a held lock then parks. */
async function guestRequestClaimed(worker: KernelWorkerFake): Promise<void> {
  const dispatcher = Reflect.get(worker.kernel, "dispatcher") as object;
  const inFlight = Reflect.get(dispatcher, "inFlightPromises") as ReadonlySet<unknown>;
  while (inFlight.size === 0) await Bun.sleep(1);
}

// Without the deadline each of these waits on the kernel for good and keeps the page.
test.each([
  ["its shutdown request", "dispose"],
  ["the drain before it", "drain"],
  ["a lane quiesce before it", "quiesce"],
])(
  "a runtime whose kernel never answers %s is stopped at the deadline, then frees the page",
  async (_wait, mode) => {
    const dropped = { dispose: "dispose", drain: "drain", quiesce: "detachLane" }[mode];
    expect(await pageReport(shutdownDeadlinePagePath, mode)).toEqual({
      // Disposal reports the kernel's loss, unsynced writes included.
      ownerLost: true,
      mayBeLost: true,
      dropped: [dropped],
      // The page is still held when the Workers stop, and free once they did.
      heldAtStop: true,
      successor: true,
    });
  },
  30_000,
);

// Requests disposal waits on before it seals the filesystem are timed too.
test("a process lane release started during suspension is stopped at the deadline", async () => {
  expect(await pageReport(shutdownDeadlinePagePath, "fence")).toEqual({
    ownerLost: true,
    mayBeLost: true,
    heldAtStop: true,
    successor: true,
    dropped: ["detachLane"],
  });
}, 30_000);

test.each([
  ["a stat", "launch", "stat"],
  ["a tmpfs mount", "launch-mount", "mountAdd"],
])(
  "an adapter launch awaiting %s the kernel never answers is stopped at the deadline",
  async (_request, mode, dropped) => {
    expect(await pageReport(shutdownDeadlinePagePath, mode)).toEqual({
      ownerLost: true,
      mayBeLost: true,
      heldAtStop: true,
      successor: true,
      // The launch's own request hears the loss, so the launch settles and disposal goes on.
      request: { ownerLost: true, mayBeLost: true },
      dropped: [dropped],
    });
  },
  30_000,
);

test("a kernel past its deadline that cannot be stopped fails pending calls with its loss and keeps the page", async () => {
  expect(await pageReport(shutdownDeadlinePagePath, "unstoppable")).toEqual({
    // The pending call hears the kernel's loss, never that the kernel is stopped or disposed.
    pending: { ownerLost: true, mayBeLost: true },
    // Disposal reports the loss and the stop failure together, and that the page stays reserved.
    aggregate: true,
    reserved: true,
    loss: { ownerLost: true, mayBeLost: true },
    stopFailure: true,
    stopsTried: true,
    guardHeld: true,
    dropped: ["stat"],
  });
}, 30_000);

test("a rolled-back construction whose kernel never answers retries its stop at the deadline", async () => {
  expect(await pageReport(shutdownDeadlinePagePath, "construction")).toEqual({
    carriesBoth: true,
    guardHeld: true,
    successor: true,
    stops: 2,
    heldAtRetry: true,
    dropped: ["dispose"],
  });
}, 30_000);
