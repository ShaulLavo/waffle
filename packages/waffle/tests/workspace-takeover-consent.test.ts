import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { connectRuntimeView, createRuntime, type Runtime } from "../index.js";
import type { DiskfsDriver } from "../vfs/diskfs/engine.js";
import type { VfsEngine } from "../vfs/engine.js";
import { Errno } from "../vfs/errno.js";
import { TakeoverDeclinedError, consentToRelease } from "../vfs/ownership/takeover.js";
import type { WorkspaceReleaseHandler, WorkspaceReleaseRequest } from "../vfs/public/types.js";
import { createBrowserWorkspacesApi, type WorkspacesApi } from "../workspaces.js";
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js";
import { kernelWorkerClass, type KernelWorkerFake } from "./fixtures/runtime-kernel-worker.js";
import { askPageRelease } from "../vfs/worker/workspace-takeover.js";
import { DriverKind } from "../vfs/types.js";

let storage: FakeBrowserStorage;
const cleanup: (() => unknown)[] = [];

beforeEach(() => {
  storage = installFakeBrowserStorage();
});

afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse())
    await Promise.resolve()
      .then(stop)
      .catch(() => {});
  storage.restore();
});

const decoder = new TextDecoder();

interface Owner {
  readonly api: WorkspacesApi;
  readonly id: string;
  readonly runtime: Runtime;
  readonly kernel: KernelWorkerFake;
}

/** A runtime owning a fresh catalog workspace, answering release requests with `handler`. */
async function owningRuntime(
  handler: WorkspaceReleaseHandler,
  releaseTimeoutMs?: number,
  onBusy?: "wait",
): Promise<Owner> {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "owned" });
  const Kernel = kernelWorkerClass();
  const kernel = new Kernel();
  const runtime = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace: id }],
    workspaceOwnership: {
      onReleaseRequest: handler,
      ...(releaseTimeoutMs !== undefined ? { releaseTimeoutMs } : {}),
      ...(onBusy ? { onBusy } : {}),
    },
    workers: { fs: () => kernel as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  await runtime.filesystem.ready();
  await runtime.filesystem.writeFileDurable("/saved.txt", new TextEncoder().encode("saved"));
  return { api, id, runtime, kernel };
}

async function readFrom(api: WorkspacesApi, id: string, path: string): Promise<string> {
  const session = await api.open(id, { writable: false });
  try {
    return decoder.decode((await session.filesystem.readFile(path)).bytes);
  } finally {
    await session.close();
  }
}

/** The page's reply to the release request `event` carries, once it sends one. */
function replyTo(event: MessageEvent): Promise<unknown> {
  const reply = (event.data as { reply: MessagePort }).reply;
  const post = reply.postMessage.bind(reply);
  const answered = Promise.withResolvers<unknown>();
  reply.postMessage = (message: unknown) => {
    answered.resolve(message);
    post(message);
  };
  return answered.promise;
}

/**
 * Hand each release request to the owner's page `lateMs` after the kernel sent it, as a loaded page
 * receives it. With `pageTimeoutMs`, the page's deadline starts on arrival, `pageTimeoutMs` from
 * then: a clock confined to the page, so its checkpoint gets the same time however late the request
 * arrives. The kernel and the requester keep their own deadlines on the real clock.
 */
function deliverReleaseRequestsLate(owner: Owner, lateMs: number, pageTimeoutMs?: number): void {
  const worker = owner.kernel as unknown as { onmessage: (event: MessageEvent) => void };
  const page = worker.onmessage;
  worker.onmessage = (event) => {
    if ((event.data as { type?: unknown })?.type !== "release-request") return page(event);
    setTimeout(() => page(arriving(event, pageTimeoutMs)), lateMs);
  };
}

/** `event` as the page receives it now: with `pageTimeoutMs`, its deadline starts now. */
function arriving(event: MessageEvent, pageTimeoutMs?: number): MessageEvent {
  if (pageTimeoutMs === undefined) return event;
  const data = { ...(event.data as object), expiresAt: Date.now() + pageTimeoutMs };
  return new MessageEvent("message", { data });
}

/** The owner kept everything: still writable, still holding the workspace lock. */
async function expectStillOwned(owner: Owner): Promise<void> {
  expect(owner.runtime.filesystem.ownershipLost).toBe(false);
  expect(storage.locks.held(`waffle-diskfs-lock-${owner.id}`)).toBe(true);
  await owner.runtime.filesystem.writeFile("/after.txt", "still mine");
  expect(await owner.runtime.filesystem.readText("/after.txt")).toBe("still mine");
}

test("an owner that checkpoints and releases hands over its checkpoint", async () => {
  const requests: string[] = [];
  const owner: Owner = await owningRuntime(async ({ workspace }) => {
    requests.push(workspace);
    await owner.runtime.filesystem.writeFileDurable(
      "/recovery.json",
      new TextEncoder().encode('{"draft":"unsaved"}'),
    );
    return "release" as const;
  });
  const result = await owner.api.requestTakeover(owner.id);
  expect(result).toMatchObject({ status: "released", lastCommit: { kind: "durable" } });
  expect(requests).toEqual([owner.id]);
  expect(owner.runtime.filesystem.ownershipLost).toBe(true);
  expect(await readFrom(owner.api, owner.id, "recovery.json")).toBe('{"draft":"unsaved"}');
  expect(await readFrom(owner.api, owner.id, "saved.txt")).toBe("saved");
});

test("an owner that declines keeps its workspace and the requester hears busy", async () => {
  const owner = await owningRuntime(() => "decline");
  expect(await owner.api.requestTakeover(owner.id)).toEqual({
    status: "busy",
    reason: "declined",
  });
  await expectStillOwned(owner);
});

test("a checkpoint that fails declines the takeover", async () => {
  const owner = await owningRuntime(async () => {
    throw new Error("storage full");
  });
  expect(await owner.api.requestTakeover(owner.id)).toEqual({
    status: "busy",
    reason: "declined",
  });
  await expectStillOwned(owner);
});

test.each([
  ["on time", 0],
  ["after the kernel's deadline", 100],
])(
  "a checkpoint that outlives releaseTimeoutMs declines and sees its signal abort, delivered %s",
  async (_delivery, lateMs) => {
    const checkpoint = Promise.withResolvers<WorkspaceReleaseRequest>();
    const owner = await owningRuntime((request) => {
      checkpoint.resolve(request);
      return new Promise<never>(() => {});
    }, 50);
    // On the real clock, a page that receives the request after the deadline never calls the
    // checkpoint ("a release request the page receives after the kernel declined never runs the
    // handler"). Here the page's deadline starts when the request arrives.
    deliverReleaseRequestsLate(owner, lateMs, 50);
    expect(await owner.api.requestTakeover(owner.id, { timeoutMs: 2_000 })).toEqual({
      status: "busy",
      reason: "declined",
    });
    // The kernel's deadline declines, and the page aborts the checkpoint on its own timer once the
    // request arrives: the requester may hear "declined" first. The checkpoint still sees its
    // abort.
    const { signal } = await checkpoint.promise;
    if (!signal.aborted)
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    expect(signal.aborted).toBe(true);
    await expectStillOwned(owner);
  },
  30_000,
);

test("no disk closes before the checkpoint resolves", async () => {
  const order: string[] = [];
  const checkpoint = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const owner = await owningRuntime(async () => {
    order.push("asked");
    asked.resolve();
    await checkpoint.promise;
    order.push("checkpointed");
    return "release" as const;
  }, 5_000);
  const [mounted] = Reflect.get(owner.kernel.kernel, "mountedDisks") as {
    readonly driver: DiskfsDriver;
  }[];
  const release = mounted!.driver.release.bind(mounted!.driver);
  mounted!.driver.release = () => {
    order.push("disk closed");
    return release();
  };
  const takeover = owner.api.requestTakeover(owner.id, { timeoutMs: 10_000 });
  await asked.promise;
  // While the owner checkpoints, its workspace stays fully open.
  await Bun.sleep(20);
  expect(mounted!.driver.isReleased).toBe(false);
  await expectStillOwned(owner);
  checkpoint.resolve();
  expect(await takeover).toMatchObject({ status: "released" });
  expect(order).toEqual(["asked", "checkpointed", "disk closed"]);
  expect(await readFrom(owner.api, owner.id, "after.txt")).toBe("still mine");
});

test("a declined takeover asks again on the next request", async () => {
  const answers: ("release" | "decline")[] = ["decline", "release"];
  const owner = await owningRuntime(() => answers.shift()!);
  expect(await owner.api.requestTakeover(owner.id)).toMatchObject({ reason: "declined" });
  expect(await owner.api.requestTakeover(owner.id)).toMatchObject({ status: "released" });
  expect(answers).toEqual([]);
  expect(owner.runtime.filesystem.ownershipLost).toBe(true);
});

test("a workspaces.open session asks its release handler too", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "session" });
  const answers: ("release" | "decline")[] = ["decline", "release"];
  const session = await api.open(id, { onReleaseRequest: () => answers.shift()! });
  const requester = createBrowserWorkspacesApi();
  expect(await requester.requestTakeover(id)).toEqual({ status: "busy", reason: "declined" });
  await session.filesystem.mkdir("kept");
  expect(await requester.requestTakeover(id)).toMatchObject({ status: "released" });
  const reopened = await requester.open(id, { writable: false });
  expect((await reopened.filesystem.stat("kept")).kind).toBe("directory");
  await reopened.close();
});

// A timer fires a delay above 2^31 - 1 ms at once: such a wait is refused, not shortened.
test.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, null, "1000"])(
  "releaseTimeoutMs %p fails EINVAL",
  async (releaseTimeoutMs) => {
    const api = createBrowserWorkspacesApi();
    const { id } = await api.create({ name: "invalid" });
    const refused = await api.open(id, { releaseTimeoutMs: releaseTimeoutMs as number }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({ errno: Errno.EINVAL });
  },
);

test("the longest timer delay is a valid releaseTimeoutMs", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "longest" });
  const session = await api.open(id, { releaseTimeoutMs: 2 ** 31 - 1 });
  await session.close();
});

/** Resolves once owners have acknowledged `count` distinct takeover requests. */
function acknowledged(count: number): Promise<void> {
  const watcher = new BroadcastChannel("waffle-workspaces-v1");
  const seen = new Set<string>();
  const done = Promise.withResolvers<void>();
  watcher.addEventListener("message", (event: MessageEvent) => {
    const message = event.data as { readonly kind?: string; readonly requestId?: string };
    if (message.kind !== "takeover-ack" || !message.requestId) return;
    seen.add(message.requestId);
    if (seen.size >= count) done.resolve();
  });
  return done.promise.finally(() => watcher.close());
}

test("overlapping requests to a session join one consent round", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "overlap" });
  const answers: PromiseWithResolvers<"release" | "decline">[] = [];
  const session = await api.open(id, {
    releaseTimeoutMs: 5_000,
    onReleaseRequest: () => {
      const answer = Promise.withResolvers<"release" | "decline">();
      answers.push(answer);
      return answer.promise;
    },
  });
  cleanup.push(() => session.close());
  const bothJoined = acknowledged(2);
  const first = createBrowserWorkspacesApi().requestTakeover(id, { timeoutMs: 10_000 });
  const second = createBrowserWorkspacesApi().requestTakeover(id, { timeoutMs: 10_000 });
  await bothJoined;
  await new Promise((resolve) => setTimeout(resolve, 0));
  // A second round would let the later answer release what the first declined.
  answers[0]?.resolve("decline");
  answers[1]?.resolve("release");
  expect(await first).toEqual({ status: "busy", reason: "declined" });
  expect(await second).toEqual({ status: "busy", reason: "declined" });
  expect(answers).toHaveLength(1);
  expect(storage.locks.held(`waffle-diskfs-lock-${id}`)).toBe(true);
  await session.filesystem.mkdir("still-open");
});

test("a release request the page receives after the kernel declined never runs the handler", async () => {
  let calls = 0;
  const owner = await owningRuntime(() => {
    calls += 1;
    return "release" as const;
  }, 50);
  const worker = owner.kernel as unknown as { onmessage: (event: MessageEvent) => void };
  const deliver = worker.onmessage;
  const held: MessageEvent[] = [];
  worker.onmessage = (event) => {
    const data = event.data as { readonly type?: string };
    if (data.type === "release-request") held.push(event);
    else deliver(event);
  };
  expect(await owner.api.requestTakeover(owner.id, { timeoutMs: 2_000 })).toEqual({
    status: "busy",
    reason: "declined",
  });
  expect(held).toHaveLength(1);
  // The page wakes up only now, after the round ended: it declines without calling the handler.
  const answer = replyTo(held[0]!);
  deliver(held[0]!);
  expect(await answer).toBe("decline");
  expect(calls).toBe(0);
  await expectStillOwned(owner);
});

interface TwoMounts {
  readonly api: WorkspacesApi;
  readonly first: string;
  readonly second: string;
  readonly runtime: Runtime;
  readonly kernel: KernelWorkerFake;
}

/** A runtime mounting two catalog workspaces, at `/` and `/second`. */
async function twoMountRuntime(
  handler: (
    workspaces: TwoMounts,
    workspace: string,
    signal: AbortSignal,
  ) => Promise<"release" | "decline">,
): Promise<TwoMounts> {
  const api = createBrowserWorkspacesApi();
  const first = (await api.create({ name: "first" })).id;
  const second = (await api.create({ name: "second" })).id;
  const Kernel = kernelWorkerClass();
  const kernel = new Kernel();
  const mounts: TwoMounts = {
    api,
    first,
    second,
    kernel,
    runtime: createRuntime({
      mounts: [
        { at: "/", type: "diskfs", workspace: first },
        { at: "/second", type: "diskfs", workspace: second, createMountPoint: true },
      ],
      workspaceOwnership: {
        releaseTimeoutMs: 5_000,
        onReleaseRequest: ({ workspace, signal }) => handler(mounts, workspace, signal),
      },
      workers: { fs: () => kernel as unknown as Worker },
    }),
  };
  cleanup.push(() => mounts.runtime.dispose());
  await mounts.runtime.filesystem.ready();
  return mounts;
}

test("a decline for the second mounted workspace keeps both", async () => {
  const asked: string[] = [];
  const owner = await twoMountRuntime(async ({ second }, workspace) => {
    asked.push(workspace);
    return workspace === second ? "decline" : "release";
  });
  expect(await owner.api.requestTakeover(owner.first, { timeoutMs: 10_000 })).toEqual({
    status: "busy",
    reason: "declined",
  });
  expect(asked).toEqual([owner.first, owner.second]);
  expect(owner.runtime.filesystem.ownershipLost).toBe(false);
  expect(storage.locks.held(`waffle-diskfs-lock-${owner.first}`)).toBe(true);
  expect(storage.locks.held(`waffle-diskfs-lock-${owner.second}`)).toBe(true);
  await owner.runtime.filesystem.writeFile("/second/kept.txt", "kept");
  expect(await owner.runtime.filesystem.readText("/second/kept.txt")).toBe("kept");
});

test("the second mounted workspace checkpoints before either disk closes", async () => {
  const asked: string[] = [];
  const owner = await twoMountRuntime(async ({ runtime, second }, workspace) => {
    asked.push(workspace);
    if (workspace === second) {
      await runtime.filesystem.writeFileDurable(
        "/second/recovery.json",
        new TextEncoder().encode('{"draft":"second"}'),
      );
    }
    return "release";
  });
  expect(await owner.api.requestTakeover(owner.first, { timeoutMs: 10_000 })).toMatchObject({
    status: "released",
  });
  expect(asked).toEqual([owner.first, owner.second]);
  expect(owner.runtime.filesystem.ownershipLost).toBe(true);
  expect(await readFrom(owner.api, owner.second, "recovery.json")).toBe('{"draft":"second"}');
});

test("disposal ends the consent under way: the handler asked is aborted and no other is asked", async () => {
  const asked: string[] = [];
  const signals: AbortSignal[] = [];
  const answer = Promise.withResolvers<"release">();
  const first = Promise.withResolvers<void>();
  const owner = await twoMountRuntime((_mounts, workspace, signal) => {
    asked.push(workspace);
    signals.push(signal);
    first.resolve();
    return answer.promise;
  });
  const takeover = owner.api.requestTakeover(owner.first, { timeoutMs: 10_000 });
  await first.promise;
  await owner.runtime.dispose();
  expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  // The page's late release reaches nobody: no other workspace is asked.
  answer.resolve("release");
  expect(await takeover).toEqual({ status: "busy", reason: "declined" });
  await Bun.sleep(50);
  expect(asked).toEqual([owner.first]);
});

/** Moves `Date.now` forward by `ms` from here on, without running any timer. */
function skewClock(ms: number): void {
  const now = Date.now;
  Date.now = () => now() + ms;
  cleanup.push(() => {
    Date.now = now;
  });
}

test("a release answered after its deadline declines even before the timer runs", async () => {
  let signal: AbortSignal | undefined;
  const consent = consentToRelease(
    (request) => {
      signal = request.signal;
      skewClock(1_000);
      return "release";
    },
    "late-ws",
    50,
  );
  expect(
    await consent.then(
      () => undefined,
      (error: unknown) => error,
    ),
  ).toBeInstanceOf(TakeoverDeclinedError);
  expect(signal?.aborted).toBe(true);
});

test("a page answer that reaches the kernel after its deadline declines", async () => {
  const asking = askPageRelease(
    (message) => {
      skewClock(1_000);
      (message as { readonly reply: MessagePort }).reply.postMessage("release");
    },
    ["late-ws"],
    Date.now() + 50,
  );
  expect(
    await asking.then(
      () => undefined,
      (error: unknown) => error,
    ),
  ).toBeInstanceOf(TakeoverDeclinedError);
});

/** Pause the kernel's next diskfs attach until `resume()`. */
function holdAttach(kernel: object) {
  const engine = Reflect.get(kernel, "engine") as VfsEngine;
  const mount = engine.mount.bind(engine);
  const attaching = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  let held = true;
  const spy = spyOn(engine, "mount");
  const release = () => {
    if (!held) return;
    held = false;
    spy.mockRestore();
  };
  spy.mockImplementation(async (...args) => {
    if (args[0].type !== DriverKind.DISKFS) return mount(...args);
    release();
    attaching.resolve();
    await resumed.promise;
    return mount(...args);
  });
  cleanup.push(() => {
    release();
    resumed.resolve();
  });
  return { attaching: attaching.promise, resume: () => resumed.resolve() };
}

test("a mount that attaches during consent is asked before any view is revoked", async () => {
  const asked: string[] = [];
  const owner: Owner = await owningRuntime((request) => {
    asked.push(request.workspace);
    return request.workspace === owner.id ? "release" : "decline";
  }, 5_000);
  const late = (await owner.api.create({ name: "late" })).id;
  const root = await owner.runtime.filesystem.root("/");
  const view = await connectRuntimeView(
    owner.runtime.createViewPort({ filesystem: { root, writable: true } }),
  );
  cleanup.push(() => view.disconnect());
  const kernel = owner.kernel.kernel;
  const held = holdAttach(kernel);
  const mounting = owner.runtime.mounts.mount({
    at: "/late",
    type: "diskfs",
    workspace: late,
    createMountPoint: true,
  });
  await held.attaching;
  const takeover = owner.api.requestTakeover(owner.id, { timeoutMs: 10_000 });
  // The late mount attaches only once the retirement has settled its set of workspaces.
  const settled = () =>
    Reflect.get(kernel, "mountsHeld") === true ||
    (Reflect.get(kernel, "takeover") as { readonly takenOver?: boolean } | undefined)?.takenOver;
  const deadline = Date.now() + 5_000;
  while (!settled() && Date.now() < deadline) await Bun.sleep(1);
  held.resume();
  expect(await takeover).toEqual({ status: "busy", reason: "declined" });
  await mounting;
  expect(decoder.decode((await view.filesystem!.readFile("saved.txt")).bytes)).toBe("saved");
  expect(asked).toEqual([owner.id, late]);
  expect(storage.locks.held(`waffle-diskfs-lock-${late}`)).toBe(true);
  await expectStillOwned(owner);
});

test("a takeover that cancels startup commits and closes before the page stops the kernel", async () => {
  const api = createBrowserWorkspacesApi();
  const first = (await api.create({ name: "first" })).id;
  const busy = (await api.create({ name: "busy" })).id;
  const blocker = await api.open(busy);
  cleanup.push(() => blocker.close());
  const lock = `waffle-diskfs-lock-${first}`;
  // A real page terminates the kernel Worker here; nothing it had not committed survives.
  const heldAtStop: boolean[] = [];
  const kernel = new (kernelWorkerClass({
    onStop: () => heldAtStop.push(storage.locks.held(lock)),
  }))();
  let calls = 0;
  const runtime: Runtime = createRuntime({
    mounts: [
      { at: "/", type: "diskfs", workspace: first },
      // Startup writes this mount point on the first workspace, uncommitted until the takeover.
      { at: "/scratch", type: "tmpfs", createMountPoint: true },
      { at: "/busy", type: "diskfs", workspace: busy, createMountPoint: true },
    ],
    workspaceOwnership: {
      onBusy: "wait",
      releaseTimeoutMs: 5_000,
      onReleaseRequest: () => {
        calls += 1;
        return "release";
      },
    },
    workers: { fs: () => kernel as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  const ready = runtime.filesystem.ready().then(
    () => "ready",
    () => "cancelled",
  );
  const mounted = () => (Reflect.get(kernel.kernel, "mountedDisks") as unknown[]).length;
  const deadline = Date.now() + 5_000;
  while (mounted() === 0 && Date.now() < deadline) await Bun.sleep(5);
  expect(await api.requestTakeover(first, { timeoutMs: 10_000 })).toMatchObject({
    status: "released",
  });
  expect(await ready).toBe("cancelled");
  expect(calls).toBe(0);
  expect(heldAtStop[0]).toBe(false);
  expect(storage.locks.held(lock)).toBe(false);
  const reopened = await api.open(first, { writable: false });
  expect((await reopened.filesystem.stat("scratch")).kind).toBe("directory");
  await reopened.close();
});

test.each([
  ["on time", 0],
  ["late", 200],
])(
  "a mount started while a takeover holds mounts fails EBUSY at once and never attaches later, delivered %s",
  async (_delivery, lateMs) => {
    const api = createBrowserWorkspacesApi();
    const leased = (await api.create({ name: "leased" })).id;
    const blocker = await api.open(leased);
    let mounting: Promise<number | string> | undefined;
    // The checkpoint answers once its mount settles, so the hold lasts until then: the kernel's
    // deadline is far longer than any delivery delay. A mount that waited for the lock instead never
    // settles while the other tab holds it, and the round declines at its deadline.
    const owner: Owner = await owningRuntime(
      async () => {
        mounting ??= owner.runtime.mounts
          .mount({ at: "/leased", type: "diskfs", workspace: leased, createMountPoint: true })
          .then(
            () => "mounted",
            (error: unknown) => (error as { errno?: number }).errno ?? "failed",
          );
        await mounting;
        return "decline" as const;
      },
      10_000,
      "wait",
    );
    deliverReleaseRequestsLate(owner, lateMs);
    expect(await owner.api.requestTakeover(owner.id, { timeoutMs: 20_000 })).toEqual({
      status: "busy",
      reason: "declined",
    });
    // The other tab lets go only after the hold lifted.
    await blocker.close();
    expect(await mounting).toBe(Errno.EBUSY);
    expect(storage.locks.held(`waffle-diskfs-lock-${leased}`)).toBe(false);
    await expectStillOwned(owner);
  },
  30_000,
);

test("a handler that mounts another workspace on every checkpoint is asked once", async () => {
  const api = createBrowserWorkspacesApi();
  const extra = [
    (await api.create({ name: "extra-1" })).id,
    (await api.create({ name: "extra-2" })).id,
    (await api.create({ name: "extra-3" })).id,
  ];
  const asked: string[] = [];
  const mounts: (number | string)[] = [];
  const owner: Owner = await owningRuntime(async ({ workspace }) => {
    asked.push(workspace);
    const next = extra[mounts.length];
    if (!next) return "release" as const;
    const outcome = await owner.runtime.mounts
      .mount({ at: `/${next}`, type: "diskfs", workspace: next, createMountPoint: true })
      .then(
        () => "mounted",
        (error: unknown) => (error as { errno?: number }).errno ?? "failed",
      );
    mounts.push(outcome);
    return "release" as const;
  }, 5_000);
  expect(await owner.api.requestTakeover(owner.id, { timeoutMs: 10_000 })).toMatchObject({
    status: "released",
  });
  expect(asked).toEqual([owner.id]);
  expect(mounts).toEqual([Errno.EBUSY]);
});

test("unmounting a requested workspace during its checkpoint still hands over its final commit", async () => {
  const owner = await twoMountRuntime(async ({ runtime, second }, workspace) => {
    if (workspace !== second) return "release";
    await runtime.filesystem.writeFile("/second/last.txt", "last");
    const mount = runtime.mounts
      .list()
      .find((info) => new TextDecoder().decode(info.at) === "/second");
    await runtime.mounts.unmount(mount!.id);
    return "release";
  });
  expect(await owner.api.requestTakeover(owner.second, { timeoutMs: 10_000 })).toMatchObject({
    status: "released",
    lastCommit: { kind: "durable" },
  });
  expect(owner.runtime.filesystem.ownershipLost).toBe(true);
  expect(await readFrom(owner.api, owner.second, "last.txt")).toBe("last");
});

test("a declined takeover keeps a waiting mount cancellable, so the next takeover releases", async () => {
  const api = createBrowserWorkspacesApi();
  const leased = (await api.create({ name: "leased" })).id;
  const blocker = await api.open(leased);
  cleanup.push(() => blocker.close());
  const answers: ("release" | "decline")[] = ["decline", "release"];
  const owner = await owningRuntime(() => answers.shift()!, 1_000, "wait");
  // This mount waits on the other session's lease from before either takeover.
  const waiting = owner.runtime.mounts
    .mount({ at: "/leased", type: "diskfs", workspace: leased, createMountPoint: true })
    .then(
      () => "mounted",
      (error: unknown) => (error as { errno?: number }).errno ?? "failed",
    );
  const lease = `waffle-diskfs-lock-${leased}`;
  const deadline = Date.now() + 5_000;
  while (storage.locks.requested.filter((name) => name === lease).length < 2) {
    if (Date.now() > deadline) throw new Error("the mount never waited on the lease");
    await Bun.sleep(1);
  }
  expect(await owner.api.requestTakeover(owner.id, { timeoutMs: 2_000 })).toEqual({
    status: "busy",
    reason: "declined",
  });
  expect(await owner.api.requestTakeover(owner.id, { timeoutMs: 2_000 })).toMatchObject({
    status: "released",
  });
  expect(await waiting).toBe(Errno.ECANCELED);
  expect(storage.locks.held(`waffle-diskfs-lock-${owner.id}`)).toBe(false);
});

test("a detached disk that closes while attaches settle still hands over its acknowledged commit", async () => {
  const owner = await twoMountRuntime(async () => "release");
  const { runtime, kernel } = owner;
  await runtime.filesystem.writeFile("/second/kept.txt", "kept");
  // An open root keeps the second disk after a detaching unmount.
  const root = await runtime.filesystem.root("/second");
  const mount = runtime.mounts
    .list()
    .find((info) => new TextDecoder().decode(info.at) === "/second");
  await runtime.mounts.unmount(mount!.id, { detach: true });
  // An unrelated mount is attaching when the takeover holds mounts.
  const other = (await owner.api.create({ name: "other" })).id;
  const held = holdAttach(kernel.kernel);
  const mounting = runtime.mounts.mount({
    at: "/other",
    type: "diskfs",
    workspace: other,
    createMountPoint: true,
  });
  await held.attaching;
  const takeover = owner.api.requestTakeover(owner.second, { timeoutMs: 10_000 });
  const deadline = Date.now() + 5_000;
  while (Reflect.get(kernel.kernel, "mountsHeld") !== true && Date.now() < deadline) {
    await Bun.sleep(1);
  }
  // The detached disk closes, and frees its lease, before the retirement snapshots its disks.
  await root.close();
  const lease = `waffle-diskfs-lock-${owner.second}`;
  while (storage.locks.held(lease) && Date.now() < deadline) await Bun.sleep(1);
  held.resume();
  expect(await takeover).toMatchObject({ status: "released", lastCommit: { kind: "durable" } });
  await mounting.catch(() => {});
  expect(runtime.filesystem.ownershipLost).toBe(true);
  expect(await readFrom(owner.api, owner.second, "kept.txt")).toBe("kept");
});
