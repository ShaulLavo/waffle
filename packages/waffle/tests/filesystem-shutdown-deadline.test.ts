import { afterEach, expect, test } from "bun:test";
import { FilesystemSection } from "../core/filesystem-section.js";
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js";
import { createRuntime } from "../index.js";
import { Errno } from "../vfs/errno.js";
import type { KernelWorkerRequest } from "../vfs/worker/protocol.js";
import { pageReport } from "./fixtures/page-process.js";
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js";
import { shutdownDeadlinePagePath } from "./fixtures/shutdown-deadline-page.js";

/** A deadline no other timer in these runtimes uses, so the spy below sees only its own. */
const DEADLINE_MS = 37;
const ownerKey = Symbol.for("waffle.runtime.owner");
const restores: (() => void)[] = [];
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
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
  restores.push(() => {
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
  return createRuntime({
    filesystem: { storage: "memory", shutdownTimeoutMs: DEADLINE_MS },
    workers: { fs: () => new Shutdown() as unknown as Worker },
  });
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
  const runtime = createRuntime({
    filesystem: { storage: "memory", shutdownTimeoutMs: 2 ** 31 - 1 },
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  await runtime.filesystem.ready();
  await runtime.dispose();
});

test("an onDispose hook slower than the deadline never spends the healthy kernel's time", async () => {
  const events: string[] = [];
  const Kernel = kernelWorkerClass({ onStop: () => events.push("stop") });
  class Recording extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type === "dispose") events.push("shutdown");
      super.postMessage(message);
    }
  }
  const runtime = createRuntime({
    filesystem: { storage: "memory", shutdownTimeoutMs: DEADLINE_MS },
    workers: { fs: () => new Recording() as unknown as Worker },
  });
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
  const events: string[] = [];
  const Kernel = kernelWorkerClass({ onStop: () => events.push("stop") });
  class Recording extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type === "dispose") events.push("shutdown");
      super.postMessage(message);
    }
  }
  const runtime = createRuntime({
    filesystem: { storage: "memory", shutdownTimeoutMs: DEADLINE_MS },
    workers: { fs: () => new Recording() as unknown as Worker },
  });
  await runtime.filesystem.ready();
  const identity = runtime.filesystem.createIdentity();
  const section = new FilesystemSection(identity);
  runtime.retainConsumer({ filesystem: identity, revoke() {}, async stop() {} });
  section.enter();
  const disposal = runtime.dispose();
  // Disposal waits on guest code here, with every kernel request answered.
  await pastDeadline();
  events.push("section closed");
  section.exit();
  await disposal;
  expect(events).toEqual(["section closed", "shutdown", "stop"]);
  expect(runtime.filesystem.state.status).toBe("disposed");
});

test("a startup parked on a workspace lock spends no deadline until disposal cancels the wait", async () => {
  const storage = installFakeBrowserStorage();
  restores.push(() => storage.restore());
  const events: string[] = [];
  const Kernel = kernelWorkerClass({ onStop: () => events.push("stop") });
  // The kernel waits on another owner's workspace lock until disposal cancels that wait.
  class Parked extends Kernel {
    private parked: KernelWorkerRequest | undefined;
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type === "init") {
        this.parked = message;
        return;
      }
      super.postMessage(message);
      if (message.type !== "cancelLockWaits" || !this.parked) return;
      events.push("lock wait cancelled");
      super.postMessage(this.parked);
      this.parked = undefined;
    }
  }
  const runtime = createRuntime({
    filesystem: { storage: "indexeddb", name: "parked", shutdownTimeoutMs: DEADLINE_MS },
    workers: { fs: () => new Parked() as unknown as Worker },
  });
  void runtime.filesystem.ready().catch(() => {});
  runtime.onDispose(async () => {
    await pastDeadline();
    events.push("hook");
  });
  await runtime.dispose();
  expect(events).toEqual(["hook", "lock wait cancelled", "stop"]);
});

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

test("an adapter launch awaiting a request the kernel never answers is stopped at the deadline", async () => {
  expect(await pageReport(shutdownDeadlinePagePath, "launch")).toEqual({
    ownerLost: true,
    mayBeLost: true,
    heldAtStop: true,
    successor: true,
    // The launch's own request hears the loss, so the launch settles and disposal goes on.
    stat: { ownerLost: true, mayBeLost: true },
    dropped: ["stat"],
  });
}, 30_000);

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
