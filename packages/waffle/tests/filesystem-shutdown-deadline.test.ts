import { afterEach, expect, test } from "bun:test";
import { createRuntime } from "../index.js";
import { Errno } from "../vfs/errno.js";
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
  const armed: ReturnType<typeof setTimeout>[] = [];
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
  expect(deadlines.armed).toHaveLength(1);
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

test.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
  "shutdownTimeoutMs %p fails EINVAL before any Worker starts",
  (shutdownTimeoutMs) => {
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
