import { afterEach, expect, test } from "bun:test";
import { FilesystemStartupStopError, SharedFilesystem } from "../browser/shared-fs.js";
import { createRuntime } from "../index.js";
import { Errno } from "../vfs/errno.js";
import { connectRuntimeView } from "../vfs/public/view.js";
import { VfsWorkerHostClient } from "../vfs/worker/host-client.js";
import { postPageReply } from "../vfs/worker/page-replies.js";
import {
  REPLY_SEND_FAILED,
  type KernelExitLockMessage,
  type KernelWorkerRequest,
  type KernelWorkerResponse,
} from "../vfs/worker/protocol.js";
import { createBrowserWorkspacesApi } from "../workspaces.js";
import {
  catalogMountHarness,
  diskMount,
  rejection,
  volumeName,
} from "./fixtures/catalog-mount-harness.js";
import { keptPageStartupPath, secondMountFails } from "./fixtures/kept-page-startup.js";
import { pageReport } from "./fixtures/page-process.js";
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js";
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js";

useGlobalWorkerRestore(afterEach);
const { cleanup, releases, withBrowserStorage, memoryRuntime } = catalogMountHarness(afterEach);

const hung = Symbol("hung");

/** The value `pending` settles with, or `hung` once the cap passes first. */
function settled(pending: Promise<unknown>, capMs = 5_000): Promise<unknown> {
  return Promise.race([
    pending.then(
      (value) => value ?? "resolved",
      (error: unknown) => error,
    ),
    Bun.sleep(capMs).then(() => hung),
  ]);
}

const pageOwner = Symbol.for("waffle.runtime.owner");

/** A runtime that keeps the page because a Worker never stopped; the test must free it. */
function releaseRetainedPage(): void {
  Reflect.deleteProperty(globalThis, pageOwner);
}

/** A real kernel Worker stand-in that records every request type and can hold some of them. */
function recordingKernel(options: Parameters<typeof kernelWorkerClass>[0] = {}) {
  const requests: string[] = [];
  const held = new Map<string, (() => void)[]>();
  const holding = new Set<string>();
  const Kernel = kernelWorkerClass(options);
  class RecordingKernel extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      requests.push(message.type);
      if (!holding.has(message.type)) return super.postMessage(message);
      const queue = held.get(message.type) ?? [];
      queue.push(() => super.postMessage(message));
      held.set(message.type, queue);
    }
  }
  const release = (type: string) => {
    holding.delete(type);
    for (const send of held.get(type)?.splice(0) ?? []) send();
  };
  releases.push(() => {
    for (const type of Array.from(holding)) release(type);
  });
  return {
    Kernel: RecordingKernel,
    requests,
    hold: (type: string) => holding.add(type),
    release,
  };
}

/**
 * A scripted kernel Worker whose kernel starts but whose ready reply cannot be sent: it answers
 * `init` with the fallback for a successful request. It holds its exit lock as a real kernel
 * Worker does, answers every other request, and can hold the replies of one request type or
 * exit silently.
 */
function lostReadyKernel(terminate: () => void = () => {}) {
  const events: string[] = [];
  const exit = Promise.withResolvers<void>();
  let holding: string | undefined;
  const held: (() => void)[] = [];
  const release = () => {
    holding = undefined;
    for (const reply of held.splice(0)) reply();
  };
  let opfsClosed = Promise.withResolvers<void>();
  opfsClosed.resolve();
  const releaseOpfsClose = () => opfsClosed.resolve();
  releases.push(release, releaseOpfsClose);
  class LostReadyKernel {
    /** The page's OPFS I/O Worker control port, from `init`: the kernel retires the Worker. */
    private opfsControl: MessagePort | undefined;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    onmessageerror: (() => void) | null = null;
    addEventListener(): void {}
    removeEventListener(): void {}
    postMessage(message: KernelWorkerRequest | KernelExitLockMessage): void {
      events.push(`kernel:${message.type}`);
      if (message.type === "holdExitLock") return this.holdExitLock(message.name);
      if (message.type === "releaseExitLock") return exit.resolve();
      if (message.type === holding) {
        held.push(() => this.reply({ id: message.id, ok: true }));
        return;
      }
      if (message.type === "dispose" && this.opfsControl) {
        void this.closeOpfs(this.opfsControl).then(() => this.reply({ id: message.id, ok: true }));
        return;
      }
      if (message.type !== "init") return this.reply({ id: message.id, ok: true });
      this.opfsControl = message.config.mounts.find((mount) => mount.opfsControl)?.opfsControl;
      this.reply({
        id: message.id,
        ok: false,
        errno: Errno.EIO,
        code: REPLY_SEND_FAILED,
        succeeded: true,
        message: "Could not send filesystem worker reply",
      });
    }
    terminate(): void {
      events.push("kernel:stop");
      terminate();
    }
    /** As the kernel's OPFS close: the disk closes over the I/O Worker, then retires it. */
    private async closeOpfs(control: MessagePort): Promise<void> {
      await opfsClosed.promise;
      const retired = Promise.withResolvers<void>();
      control.onmessage = (event: MessageEvent) => {
        if (event.data === "retired") retired.resolve();
      };
      control.postMessage("retire");
      await retired.promise;
      events.push("kernel:opfs-retired");
    }
    private holdExitLock(name: string): void {
      void navigator.locks.request(name, {}, () => exit.promise);
      this.reply({ type: "exit-lock", name, held: true });
    }
    private reply(data: unknown): void {
      queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data })));
    }
  }
  return {
    Kernel: LostReadyKernel,
    events,
    /** Hold the replies to `type` until `release`. */
    hold: (type: string) => {
      holding = type;
    },
    release,
    /** Hold the OPFS disk's close, which still needs the I/O Worker, until `releaseOpfsClose`. */
    holdOpfsClose: () => {
      opfsClosed = Promise.withResolvers<void>();
    },
    releaseOpfsClose,
    /** The Worker's thread ends without an error event: only its exit lock reports it. */
    exitSilently: () => exit.resolve(),
  };
}

test("dispose after a startup that failed ENOENT resolves and frees the page for a retry", async () => {
  const { idb, locks } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const { id } = await workspaces.create({ name: "looked up" });
  // The embedder's lookup sees the workspace; it is removed before the runtime opens it.
  const listed = await workspaces.list();
  expect(listed.map((workspace) => workspace.id)).toContain(id);
  await workspaces.remove(id);
  const Kernel = kernelWorkerClass();
  const failed = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace: id }],
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => failed.dispose());
  expect(await rejection(failed.filesystem.ready())).toMatchObject({ errno: Errno.ENOENT });
  // The open failure was reported once, by ready(); teardown has nothing new to report.
  expect(await failed.dispose()).toBeUndefined();
  expect(failed.disposed).toBe(true);
  expect(failed.filesystem.state.status).toBe("disposed");
  expect((await locks.query()).held).toEqual([]);
  expect(idb.databases.has(volumeName(id))).toBe(false);
  const fresh = await workspaces.create({ name: "fresh" });
  const retry = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace: fresh.id }],
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => retry.dispose());
  await retry.filesystem.ready();
  await retry.filesystem.writeFile("/retry.txt", "ok");
  await retry.dispose();
});

test("dispose after a failed startup still reports a new teardown failure", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const { id } = await workspaces.create({ name: "removed" });
  await workspaces.remove(id);
  const Kernel = kernelWorkerClass();
  const runtime = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace: id }],
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  const teardown = new Error("cleanup hook failed");
  runtime.onDispose(() => {
    throw teardown;
  });
  expect(await rejection(runtime.filesystem.ready())).toMatchObject({ errno: Errno.ENOENT });
  expect(await rejection(runtime.dispose())).toBe(teardown);
});

/** A kept-page case of `kept-page-startup.ts`, in its own process. */
const keptPage = (...args: string[]) => pageReport(keptPageStartupPath, ...args);

test("a refused startup whose kernel cannot stop is shut down, unlocked, and keeps the page", async () => {
  expect(await keptPage()).toEqual({
    // The open error reaches both readiness channels, not the stop failure.
    readyErrno: true,
    failedStageErrno: true,
    lastStage: "failed",
    // The unstopped Worker is a new teardown failure: disposal retries the stop, then rejects
    // with exactly that failure and keeps the page.
    disposalIsStopFailure: true,
    stops: 2,
    // The live kernel still gets its shutdown request, which releases the root's workspace lock.
    shutdownRequested: true,
    heldLocks: 0,
    guardHeld: true,
  });
}, 40_000);

test("dispose retries a kernel stop that failed at startup and then frees the page", async () => {
  withBrowserStorage();
  const { mounts } = await secondMountFails();
  let stops = 0;
  const Kernel = kernelWorkerClass({
    onStop: () => {
      stops++;
      if (stops === 1) throw new Error("terminate failed once");
    },
  });
  const runtime = createRuntime({
    mounts,
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(releaseRetainedPage);
  expect(await rejection(runtime.filesystem.ready())).toMatchObject({ errno: Errno.ENOENT });
  await runtime.dispose();
  expect(stops).toBe(2);
  const retry = memoryRuntime();
  await retry.filesystem.ready();
});

test("filesystem.drain() keeps rejecting after a failed startup", async () => {
  withBrowserStorage();
  const { removed } = await secondMountFails();
  const Kernel = kernelWorkerClass();
  const fs = new SharedFilesystem({
    mounts: [{ at: "/", type: "diskfs", workspace: removed }],
    worker: () => new Kernel() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.ENOENT });
  expect(await rejection(fs.drain())).toMatchObject({ errno: Errno.ENOENT });
});

test("a ready observer that throws rejects drain(), and disposal still drains the kernel", async () => {
  const kernel = recordingKernel();
  const thrown = new Error("ready observer failed");
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: () => new kernel.Kernel() as unknown as Worker },
    onStartupStage: (stage) => {
      if (stage === "ready") throw thrown;
    },
  });
  cleanup.push(() => runtime.dispose());
  expect(await rejection(runtime.filesystem.ready())).toBe(thrown);
  expect(await rejection(runtime.filesystem.drain())).toBe(thrown);
  // The kernel runs: teardown joins its drain, and waits for the answer.
  kernel.hold("drain");
  const disposal = settled(runtime.dispose(), 200);
  expect(await disposal).toBe(hung);
  expect(kernel.requests).toContain("drain");
  kernel.release("drain");
  expect(await settled(runtime.dispose())).toBe("resolved");
});

test("a mount queued in the kernel when startup fails rejects, and dispose settles", async () => {
  withBrowserStorage();
  const { mounts, removed } = await secondMountFails();
  // The kernel never answers the queued mount: startup fails and the Worker stops first.
  const kernel = recordingKernel();
  kernel.hold("mountAdd");
  const fs = new SharedFilesystem({
    mounts,
    worker: () => new kernel.Kernel() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  const queued = fs.mounts.mount(diskMount(removed, "/late"));
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.ENOENT });
  expect(await settled(queued)).toMatchObject({ errno: Errno.ENOENT });
  expect(await settled(fs.dispose())).toBe("resolved");
}, 30_000);

// The failed state's observer runs only once the refused startup is fenced, so it may dispose.
test("a dispose from the failed state change still fences the startup and settles a queued mount", async () => {
  withBrowserStorage();
  const { mounts, removed } = await secondMountFails();
  const kernel = recordingKernel();
  kernel.hold("mountAdd");
  let disposing: Promise<unknown> | undefined;
  const fs: SharedFilesystem = new SharedFilesystem({
    mounts,
    worker: () => new kernel.Kernel() as unknown as Worker,
    onStateChange: (state) => {
      if (state.status === "failed") disposing ??= settled(fs.dispose());
    },
  });
  cleanup.push(() => fs.dispose());
  const queued = fs.mounts.mount(diskMount(removed, "/late"));
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.ENOENT });
  expect(await settled(queued)).toMatchObject({ errno: Errno.ENOENT });
  expect(await disposing).toBe("resolved");
  expect(fs.stopped).toBe(true);
}, 30_000);

test("a started kernel whose ready reply was lost keeps answering, and dispose closes it", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const root = await workspaces.create({ name: "root" });
  const late = await workspaces.create({ name: "late" });
  let stops = 0;
  const kernel = recordingKernel({ onStop: () => stops++ });
  // The real kernel starts, but the reply carrying that cannot be sent.
  class LostReplyKernel extends kernel.Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type !== "init") return super.postMessage(message);
      kernel.requests.push(message.type);
      void this.replyLost(message);
    }
    private async replyLost(init: KernelWorkerRequest): Promise<void> {
      const post = (reply: KernelWorkerResponse) => {
        if (reply.id === init.id && reply.ok) throw new DOMException("lost", "DataCloneError");
        queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: reply })));
      };
      await postPageReply(post, init, await this.kernel.handleRequest(init));
    }
  }
  const fs = new SharedFilesystem({
    mounts: [{ at: "/", type: "diskfs", workspace: root.id }],
    worker: () => new LostReplyKernel() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  const mounted = fs.mounts.mount(diskMount(late.id));
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.EIO, succeeded: true });
  // The running kernel's answer to the queued mount still reaches the page.
  expect(await mounted).toMatchObject({ type: "diskfs", volume: `diskfs:${late.id}` });
  expect(stops).toBe(0);
  await fs.dispose();
  // Disposal closed the started kernel gracefully, then stopped its Worker.
  expect(kernel.requests).toContain("dispose");
  expect(stops).toBe(1);
});

function scriptedOpfsIoWorker(onTerminate: (deliverClose: () => void) => void) {
  return class ScriptedOpfsIo {
    private readonly closeListeners = new Set<(event: Event) => void>();
    addEventListener(type: string, listener: (event: Event) => void): void {
      if (type === "close") this.closeListeners.add(listener);
    }
    removeEventListener(type: string, listener: (event: Event) => void): void {
      if (type === "close") this.closeListeners.delete(listener);
    }
    postMessage(): void {}
    terminate(): void {
      onTerminate(() => {
        for (const listener of Array.from(this.closeListeners))
          listener({ isTrusted: true } as Event);
      });
    }
  };
}

test("a kernel whose ready reply was lost keeps its OPFS I/O Worker until its disk closed", async () => {
  withBrowserStorage();
  const kernel = lostReadyKernel();
  const OpfsIo = scriptedOpfsIoWorker((deliverClose) => {
    kernel.events.push("opfs:stop");
    deliverClose();
  });
  const restoreWorker = swapGlobalWorker(
    class {
      constructor(url: string | URL) {
        if (String(url).endsWith("#opfs-io")) return new OpfsIo();
        return new kernel.Kernel();
      }
    },
  );
  let fs: SharedFilesystem;
  try {
    fs = new SharedFilesystem({
      storage: "opfs",
      name: "lost-ready",
      worker: "https://waffle.test/fs-worker.js",
    });
  } finally {
    restoreWorker();
  }
  cleanup.push(() => fs.dispose());
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.EIO, succeeded: true });
  // Nothing is stopped yet: the kernel is live and its final sync needs the I/O Worker.
  expect(kernel.events).not.toContain("opfs:stop");
  kernel.holdOpfsClose();
  const disposal = fs.dispose();
  // The kernel is closing its disk over the I/O Worker: the page must keep that Worker up.
  expect(await settled(disposal, 200)).toBe(hung);
  expect(kernel.events).toContain("kernel:dispose");
  expect(kernel.events).not.toContain("opfs:stop");
  kernel.releaseOpfsClose();
  expect(await settled(disposal)).toBe("resolved");
  const order = kernel.events.filter((event) =>
    ["kernel:dispose", "opfs:stop", "kernel:opfs-retired", "kernel:stop"].includes(event),
  );
  // The kernel retires the I/O Worker once its disk closed, then the page stops the kernel.
  expect(order).toEqual(["kernel:dispose", "opfs:stop", "kernel:opfs-retired", "kernel:stop"]);
});

test("a kernel whose ready reply was lost and that exits silently during disposal settles it", async () => {
  withBrowserStorage();
  let stops = 0;
  const kernel = lostReadyKernel(() => {
    stops++;
    if (stops === 1) throw new Error("terminate failed once");
  });
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: () => new kernel.Kernel() as unknown as Worker },
  });
  cleanup.push(releaseRetainedPage);
  expect(await rejection(runtime.filesystem.ready())).toMatchObject({ succeeded: true });
  kernel.hold("drain");
  const disposal = runtime.dispose();
  expect(await settled(disposal, 200)).toBe(hung);
  expect(kernel.events).toContain("kernel:drain");
  // Only the Worker's exit lock reports the exit; the page must still be watching it.
  kernel.exitSilently();
  expect(await settled(disposal)).toBe("resolved");
  expect(runtime.disposed).toBe(true);
}, 30_000);

/** The real kernel Worker stand-in, holding its exit lock as `exit-lock.ts` does. */
function exitLockKernel(options: Parameters<typeof kernelWorkerClass>[0] = {}) {
  const requests: string[] = [];
  const exitLocks = new Map<string, () => void>();
  const Kernel = kernelWorkerClass(options);
  class ExitLockKernel extends Kernel {
    override postMessage(message: KernelWorkerRequest | KernelExitLockMessage): void {
      requests.push(message.type);
      if (message.type === "releaseExitLock") return exitLocks.get(message.name)?.();
      if (message.type !== "holdExitLock") return super.postMessage(message);
      const released = Promise.withResolvers<void>();
      exitLocks.set(message.name, released.resolve);
      void navigator.locks.request(message.name, {}, () => released.promise);
      const data = { type: "exit-lock", name: message.name, held: true };
      queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data })));
    }
  }
  return { Kernel: ExitLockKernel, requests };
}

test("open() never keeps a refused startup's exit watch, whatever its options carry", async () => {
  const { locks } = withBrowserStorage();
  const { Kernel } = exitLockKernel();
  const worker = new Kernel() as unknown as Worker;
  // A caller's options object that also carries the owner-only retention.
  const options = { worker, retainExitWatch: true } as { readonly worker: Worker };
  const refused = { mounts: [{ at: "/", type: "diskfs" as const, workspace: "w".repeat(2048) }] };
  expect(await rejection(VfsWorkerHostClient.open(refused, options))).toBeInstanceOf(Error);
  // The caller keeps the Worker and starts it again.
  const client = await VfsWorkerHostClient.open(
    { mounts: [{ at: "/", type: "tmpfs" }] },
    { worker },
  );
  await client.dispose();
  // Released exit locks leave the lock manager a few microtasks after their holder resolves.
  await Bun.sleep(10);
  expect((await locks.query()).held).toEqual([]);
});

test("a constructor aborted by its opening observer withdraws the exit watch of an unstoppable kernel", async () => {
  const { locks } = withBrowserStorage();
  const { mounts } = await secondMountFails();
  const stuck = new Error("terminate failed");
  const kernel = exitLockKernel({
    onStop: () => {
      throw stuck;
    },
  });
  const opening = new Error("opening observer failed");
  const construct = () =>
    new SharedFilesystem(
      { mounts, worker: () => new kernel.Kernel() as unknown as Worker },
      (stage) => {
        if (stage === "opening") throw opening;
      },
    );
  expect(construct).toThrow(FilesystemStartupStopError);
  // The refused startup settles with no owner left to observe it; the watch is withdrawn.
  await Bun.sleep(50);
  expect(kernel.requests).toContain("releaseExitLock");
  expect(
    (await locks.query()).held.filter(({ name }) => name.startsWith("waffle-vfs-kernel-exit-")),
  ).toEqual([]);
});

test("a view port requested during a startup that fails settles its handshake", async () => {
  withBrowserStorage();
  const { removed } = await secondMountFails();
  const Kernel = kernelWorkerClass();
  const fs = new SharedFilesystem({
    mounts: [{ at: "/", type: "diskfs", workspace: removed }],
    worker: () => new Kernel() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  const port = fs.createViewPort({});
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.ENOENT });
  await fs.dispose();
  // The kernel never answered on the view port: the page answers the refusal itself.
  expect(await settled(connectRuntimeView(port))).toMatchObject({ errno: Errno.EACCES });
}, 30_000);

/** Abort reasons an `AbortSignal` may carry: `ready()` must reject with each one as given. */
const abortReasons: Record<string, () => unknown> = {
  "an Error": () => new Error("startup abandoned"),
  "a string": () => "route changed",
  "a plain object": () => ({ kind: "route changed" }),
  // `String()` of this throws, so a reason must never need a string form.
  "a null-prototype object": () => Object.create(null),
  // The signal substitutes its own `AbortError`.
  undefined: () => undefined,
  // Any inspection of this throws, `instanceof` included: a reason is passed through unread.
  "a revoked proxy": () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  },
};

/** Startup stages and state after `ready()` rejected with `signal`'s reason, by identity. */
async function expectAbandonedWith(
  runtime: ReturnType<typeof createRuntime>,
  signal: AbortSignal,
  stages: string[],
): Promise<void> {
  // Boxed and compared by identity: resolving a promise with a revoked proxy, or passing it to
  // `expect()`, inspects it, which throws.
  const outcome = await runtime.filesystem.ready().then(
    () => ({ rejected: false, reason: undefined }),
    (reason: unknown) => ({ rejected: true, reason }),
  );
  expect(outcome.rejected).toBe(true);
  expect(outcome.reason === signal.reason).toBe(true);
  const state = runtime.filesystem.state;
  expect(state.status).toBe("failed");
  expect(state.status === "failed" && state.error instanceof Error).toBe(true);
  expect(stages.at(-1)).toBe("failed");
}

test.each(
  ["memory", "indexeddb"].flatMap((storage) =>
    Object.keys(abortReasons).map((reason) => [storage, reason] as const),
  ),
)(
  "an already-aborted ownership signal fails a %s startup's ready() with %s",
  async (storage, kind) => {
    if (storage === "indexeddb") withBrowserStorage();
    const Kernel = kernelWorkerClass();
    const signal = AbortSignal.abort(abortReasons[kind]!());
    const stages: string[] = [];
    const runtime = createRuntime({
      filesystem: { storage: storage as "memory" | "indexeddb", name: "abandoned" },
      workers: { fs: () => new Kernel() as unknown as Worker },
      workspaceOwnership: { signal },
      onStartupStage: (stage) => stages.push(stage),
    });
    cleanup.push(() => runtime.dispose().catch(() => {}));
    // However fast the kernel answers its init, an abandoned startup never reports ready.
    await expectAbandonedWith(runtime, signal, stages);
  },
);

/** A kernel that aborts `controller` `hops` microtasks after the page received its `init` answer. */
function abortAfterInit(controller: AbortController, reason: unknown, hops: number) {
  const Kernel = kernelWorkerClass();
  return class AbortAfterInit extends Kernel {
    private initId: number | undefined;
    private handler: ((event: MessageEvent) => void) | null = null;
    constructor() {
      super();
      // The fixture's `onmessage` is an own field: wrap whatever the page assigns to it.
      Object.defineProperty(this, "onmessage", {
        get: () => (event: MessageEvent) => this.received(event),
        set: (handler: ((event: MessageEvent) => void) | null) => {
          this.handler = handler;
        },
      });
    }
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type === "init") this.initId = message.id;
      super.postMessage(message);
    }
    private received(event: MessageEvent): void {
      this.handler?.(event);
      if ((event.data as { id?: number }).id !== this.initId) return;
      let left = hops;
      const step = (): void => (left-- > 0 ? queueMicrotask(step) : controller.abort(reason));
      queueMicrotask(step);
    }
  };
}

// One microtask after the kernel answered, the startup has settled its race but not reported ready.
test.each(Object.keys(abortReasons))(
  "a signal aborted just after the kernel answered fails ready() with %s",
  async (kind) => {
    const controller = new AbortController();
    const Kernel = abortAfterInit(controller, abortReasons[kind]!(), 1);
    const stages: string[] = [];
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: { fs: () => new Kernel() as unknown as Worker },
      workspaceOwnership: { signal: controller.signal },
      onStartupStage: (stage) => stages.push(stage),
    });
    cleanup.push(() => runtime.dispose().catch(() => {}));
    await expectAbandonedWith(runtime, controller.signal, stages);
  },
);

test("an abort from the disposed state change leaves a disposed startup's own outcome", async () => {
  withBrowserStorage();
  const controller = new AbortController();
  const Kernel = kernelWorkerClass();
  // The kernel never answers init: only disposal settles the startup.
  class HeldInit extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type !== "init") super.postMessage(message);
    }
  }
  const runtime = createRuntime({
    filesystem: {
      storage: "indexeddb",
      name: "disposed",
      onStateChange: (state) => {
        if (state.status === "disposed") controller.abort(new Error("aborted after disposal"));
      },
    },
    workers: { fs: () => new HeldInit() as unknown as Worker },
    workspaceOwnership: { signal: controller.signal },
  });
  const ready = rejection(runtime.filesystem.ready());
  await runtime.dispose().catch(() => {});
  // The signal did not abandon this startup, so its late reason replaces nothing.
  const error = await ready;
  expect(error).not.toBe(controller.signal.reason);
  expect(String(error)).toMatch(/disposed/);
});

test("an abort that arrives while disposal calls the kernel joins that disposal", async () => {
  withBrowserStorage();
  const controller = new AbortController();
  const kernel = recordingKernel();
  let stops = 0;
  // The kernel waits on its workspace lock, so init never answers; the signal aborts from inside
  // disposal's first kernel call, before `dispose()` returned.
  class AbortOnCancel extends kernel.Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type === "init") return;
      super.postMessage(message);
      if (message.type === "endParkedWaits") controller.abort(new Error("aborted during disposal"));
    }
    override terminate(): void {
      stops++;
      super.terminate();
    }
  }
  kernel.hold("dispose");
  const runtime = createRuntime({
    filesystem: { storage: "indexeddb", name: "reentrant" },
    workers: { fs: () => new AbortOnCancel() as unknown as Worker },
    workspaceOwnership: { signal: controller.signal },
  });
  const ready = rejection(runtime.filesystem.ready());
  const disposing = settled(runtime.dispose());
  // One disposal: one request ending parked waits, and no stop before the kernel answers its shutdown.
  expect(await Promise.race([disposing, Bun.sleep(200).then(() => hung)])).toBe(hung);
  expect(kernel.requests.filter((type) => type === "endParkedWaits")).toHaveLength(1);
  expect(stops).toBe(0);
  kernel.release("dispose");
  expect(await disposing).toBe("resolved");
  expect(stops).toBeGreaterThan(0);
  // The abort joined a disposal already under way: readiness keeps that disposal's outcome.
  expect((await settled(ready)) === controller.signal.reason).toBe(false);
});

// Failure reporting runs observers; one that throws must not replace the signal's reason.
test.each(["state", "stage"] as const)(
  "a %s observer that throws on failure leaves ready() the signal's reason",
  async (observer) => {
    const signal = AbortSignal.abort(new Error("startup abandoned"));
    const stages: string[] = [];
    const runtime = createRuntime({
      filesystem: {
        storage: "memory",
        onStateChange: (state) => {
          if (observer === "state" && state.status === "failed") throw new Error("state observer");
        },
      },
      workers: { fs: () => new (kernelWorkerClass())() as unknown as Worker },
      workspaceOwnership: { signal },
      onStartupStage: (stage) => {
        stages.push(stage);
        if (observer === "stage" && stage === "failed") throw new Error("stage observer");
      },
    });
    cleanup.push(() => runtime.dispose().catch(() => {}));
    await expectAbandonedWith(runtime, signal, stages);
  },
);

test("an admitted stat and a watch opened after an abandoned startup failed get its Error, never the signal's reason", async () => {
  // `String()` of this throws: only `ready()` may ever hold it.
  const signal = AbortSignal.abort(Object.create(null));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  cleanup.push(() => process.off("unhandledRejection", onUnhandled));
  const late: { watch?: { closed: Promise<void> } } = {};
  const errors: unknown[] = [];
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: () => new (kernelWorkerClass())() as unknown as Worker },
    workspaceOwnership: { signal },
    onStartupStage: (stage) => {
      if (stage !== "failed") return;
      // Registered after the failure ended the watches that existed then.
      late.watch = runtime.filesystem.watch("/", { onError: (error) => errors.push(error) });
    },
  });
  cleanup.push(() => runtime.dispose().catch(() => {}));
  // Admitted before the abandonment disposes the filesystem, so it waits on the startup itself.
  const admitted = runtime.filesystem.stat("/").then(
    () => "resolved",
    (error: unknown) => error,
  );
  const outcome = await runtime.filesystem.ready().then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(outcome === signal.reason).toBe(true);
  const state = runtime.filesystem.state;
  const failure = state.status === "failed" ? state.error : undefined;
  expect(failure).toBeInstanceOf(Error);
  expect((await settled(admitted)) === failure).toBe(true);
  expect(await settled(late.watch!.closed)).toBe("resolved");
  expect(errors).toHaveLength(1);
  expect(errors[0] === failure).toBe(true);
  await Bun.sleep(0);
  expect(unhandled).toEqual([]);
});

// Each delay lands before, inside or after the turns between the kernel's answer and readiness.
test.each([0, 1, 2, 3, 4, 5])(
  "a signal aborted %p microtasks after the kernel answered never leaves a disposed startup ready",
  async (hops) => {
    const controller = new AbortController();
    const reason = new Error("startup abandoned late");
    const Kernel = abortAfterInit(controller, reason, hops);
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: { fs: () => new Kernel() as unknown as Worker },
      workspaceOwnership: { signal: controller.signal },
    });
    cleanup.push(() => runtime.dispose().catch(() => {}));
    const outcome = await runtime.filesystem.ready().then(
      () => "ready",
      (error: unknown) => (error === reason ? "failed" : error),
    );
    // Abandoned in time, readiness fails with the reason; otherwise the startup finished first.
    expect(outcome).toBe(runtime.filesystem.state.status);
  },
);

/** Runtime options whose getter throws `failure` once the filesystem's kernel Worker started. */
const throwingAfterStart = {
  "a programs option": (failure: Error) => ({
    programs: {
      get onDemand(): never {
        throw failure;
      },
    },
  }),
  "a workspaceOwnership signal": (failure: Error) => ({
    workspaceOwnership: {
      get signal(): never {
        throw failure;
      },
    },
  }),
};

test.each(Object.entries(throwingAfterStart))(
  "a runtime whose construction fails at %s stops its filesystem and frees the page",
  (_option, throwing) => {
    let starts = 0;
    let stops = 0;
    const Kernel = kernelWorkerClass({ onStart: () => starts++, onStop: () => stops++ });
    const failure = new Error("option unavailable");
    expect(() =>
      createRuntime({
        filesystem: { storage: "memory" },
        workers: { fs: () => new Kernel() as unknown as Worker },
        ...throwing(failure),
      }),
    ).toThrow(failure);
    // Every kernel Worker it started is stopped, and the page has no owner left.
    expect(stops).toBe(starts);
    expect(Reflect.get(globalThis, pageOwner)).toBeUndefined();
    const next = createRuntime({
      filesystem: { storage: "memory" },
      workers: { fs: () => new Kernel() as unknown as Worker },
    });
    cleanup.push(() => next.dispose());
  },
);

test("a runtime whose construction fails and whose stop succeeds on retry frees the page", async () => {
  // A regression keeps the page and its allocator: it runs in its own process, as a kept page does.
  expect(await keptPage("construction-retry")).toEqual({
    stopFailure: true,
    carriesBoth: true,
    // Until the filesystem's disposal retries the stop, the Worker may still map its lanes.
    guardHeld: true,
    shutdownRequested: true,
    stops: 2,
    // The retry proved it stopped: the runtime returned its charges and freed the page.
    successor: true,
  });
}, 40_000);

test("a runtime whose construction fails and whose filesystem cannot stop keeps the page", async () => {
  expect(await keptPage("construction")).toEqual({
    // The construction failure and the stop failure both reach the embedder.
    stopFailure: true,
    carriesBoth: true,
    // A Worker that did not stop may still map its lanes: no successor starts over them.
    guardHeld: true,
    // The live kernel still gets its shutdown request, which releases its workspace locks, and
    // the filesystem's disposal tries the stop once more.
    shutdownRequested: true,
    stops: 2,
  });
}, 40_000);

test.each(["memory", "indexeddb"] as const)(
  "dispose after a startup its already-aborted ownership signal abandoned, on %s storage, resolves and frees the page",
  async (storage) => {
    if (storage === "indexeddb") withBrowserStorage();
    let starts = 0;
    let stops = 0;
    const Kernel = kernelWorkerClass({ onStart: () => starts++, onStop: () => stops++ });
    const runtime = createRuntime({
      filesystem: { storage, name: "aborted" },
      workers: { fs: () => new Kernel() as unknown as Worker },
      workspaceOwnership: { signal: AbortSignal.abort(new Error("startup abandoned")) },
    });
    await runtime.filesystem.ready().catch(() => {});
    // The aborted startup already disposed the filesystem: the runtime's drain has nothing to join.
    await runtime.dispose();
    expect(stops).toBe(starts);
    expect(Reflect.get(globalThis, pageOwner)).toBeUndefined();
  },
);

function failingOpfsRuntime(options: {
  readonly name: string;
  readonly onKernelStop?: (count: number) => void;
  readonly holdDispose?: boolean;
}) {
  let kernelStops = 0;
  let opfsStops = 0;
  let disposeRequests = 0;
  let deliverOpfsClose: (() => void) | undefined;
  class RefusingKernel {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    onmessageerror: (() => void) | null = null;
    addEventListener(): void {}
    removeEventListener(): void {}
    postMessage(message: KernelWorkerRequest): void {
      if (message.type === "dispose") {
        disposeRequests++;
        if (options.holdDispose) return;
      }
      if (message.type !== "init") {
        queueMicrotask(() =>
          this.onmessage?.(new MessageEvent("message", { data: { id: message.id, ok: true } })),
        );
        return;
      }
      queueMicrotask(() =>
        this.onmessage?.(
          new MessageEvent("message", {
            data: { id: message.id, ok: false, errno: Errno.ENOENT, message: "missing" },
          }),
        ),
      );
    }
    terminate(): void {
      kernelStops++;
      options.onKernelStop?.(kernelStops);
    }
  }
  const DelayedOpfsIo = scriptedOpfsIoWorker((deliverClose) => {
    opfsStops++;
    deliverOpfsClose = deliverClose;
  });
  const restoreWorker = swapGlobalWorker(
    class {
      constructor(url: string | URL) {
        if (String(url).endsWith("#opfs-io")) return new DelayedOpfsIo();
        return new RefusingKernel();
      }
    },
  );
  let runtime: ReturnType<typeof createRuntime>;
  try {
    runtime = createRuntime({
      filesystem: { storage: "opfs", name: options.name },
      workers: { fs: "https://waffle.test/fs-worker.js" },
    });
  } finally {
    restoreWorker();
  }
  cleanup.push(releaseRetainedPage);
  cleanup.push(() => runtime.dispose());
  return {
    runtime,
    counts: () => ({ kernelStops, opfsStops, disposeRequests }),
    deliverOpfsClose: () => deliverOpfsClose!(),
  };
}

test("dispose retries a kernel stop that threw after delayed OPFS I/O exit proof", async () => {
  withBrowserStorage();
  const harness = failingOpfsRuntime({
    name: "delayed-opfs-retry",
    onKernelStop: (count) => {
      if (count === 1) throw new Error("kernel terminate failed once");
    },
  });
  // Startup fails ENOENT, which requests OPFS I/O termination while exit proof is still delayed.
  expect(await rejection(harness.runtime.filesystem.ready())).toMatchObject({
    errno: Errno.ENOENT,
  });
  expect(harness.counts()).toMatchObject({ opfsStops: 1, kernelStops: 0 });
  // Delivering OPFS I/O exit proof triggers the first kernel terminate(), which throws.
  harness.deliverOpfsClose();
  await Bun.sleep(10);
  expect(harness.counts().kernelStops).toBe(1);
  // Disposal retries the kernel stop, succeeds, and frees the page for a successor runtime.
  await harness.runtime.dispose();
  expect(harness.counts().kernelStops).toBe(2);
  const retry = memoryRuntime();
  await retry.filesystem.ready();
});

test("dispose immediately after failed OPFS startup joins pending OPFS exit proof without hanging", async () => {
  withBrowserStorage();
  const harness = failingOpfsRuntime({
    name: "immediate-dispose-pending-opfs",
    holdDispose: true,
  });
  expect(await rejection(harness.runtime.filesystem.ready())).toMatchObject({
    errno: Errno.ENOENT,
  });
  expect(harness.counts()).toMatchObject({ opfsStops: 1, kernelStops: 0 });
  const disposing = harness.runtime.dispose();
  await Bun.sleep(10);
  // Disposal waits for OPFS exit proof instead of asking the kernel to dispose early.
  expect(harness.counts()).toMatchObject({ disposeRequests: 0, kernelStops: 0 });
  harness.deliverOpfsClose();
  expect(await settled(disposing)).toBe("resolved");
  expect(harness.counts()).toMatchObject({ disposeRequests: 0, kernelStops: 1 });
  const retry = memoryRuntime();
  await retry.filesystem.ready();
});

test("dispose joining pending OPFS exit proof retries a transient kernel terminate throw on the next dispose", async () => {
  withBrowserStorage();
  const harness = failingOpfsRuntime({
    name: "overlap-opfs-kernel-stop-retry",
    holdDispose: true,
    onKernelStop: (count) => {
      if (count === 1) throw new Error("kernel terminate failed once");
    },
  });
  expect(await rejection(harness.runtime.filesystem.ready())).toMatchObject({
    errno: Errno.ENOENT,
  });
  expect(harness.counts()).toMatchObject({ opfsStops: 1, kernelStops: 0 });
  // Start disposal while OPFS I/O exit proof is still pending.
  const first = harness.runtime.dispose();
  await Bun.sleep(10);
  expect(harness.counts()).toMatchObject({ disposeRequests: 0, kernelStops: 0 });
  // OPFS exit proof resolves and triggers the first kernel terminate(), which throws.
  harness.deliverOpfsClose();
  expect(String(await rejection(first))).toContain("kernel terminate failed once");
  expect(harness.counts().kernelStops).toBe(1);
  // The page guard stays held while the kernel has not stopped.
  expect(Reflect.get(globalThis, pageOwner)).toBeDefined();
  // A subsequent dispose() retries kernel termination, succeeds, and releases the page guard.
  await harness.runtime.dispose();
  expect(harness.counts().kernelStops).toBe(2);
  expect(Reflect.get(globalThis, pageOwner)).toBeUndefined();
  const retry = memoryRuntime();
  await retry.filesystem.ready();
});
