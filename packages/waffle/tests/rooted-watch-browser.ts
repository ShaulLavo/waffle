import {
  createRuntime,
  type FilesystemWatchEvent,
  type FilesystemWatchHandle,
  type Runtime,
  type WatchResyncReason,
} from "../index.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { FilesystemClient } from "../fs/client.js";
import type { FilesystemConnection } from "../fs/protocol.js";
import {
  closeRequestMemory,
  FilesystemTransportError,
  requestMemoryExhausted,
} from "../fs/request-memory.js";
import type { WatchGuestRequest } from "./fixtures/rooted-watch-guest-worker.js";

const project = "/parent/project";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function deferredLog<T>() {
  const values: T[] = [];
  const change = new EventTarget();
  return {
    values,
    push(value: T) {
      values.push(value);
      change.dispatchEvent(new Event("change"));
    },
    async until(match: (value: T) => boolean): Promise<T> {
      for (;;) {
        const value = values.find(match);
        if (value !== undefined) return value;
        await new Promise<void>((resolve) =>
          change.addEventListener("change", () => resolve(), { once: true }),
        );
      }
    },
  };
}

function guestWorker(runtime: Runtime) {
  const connection = runtime.filesystem.fork();
  const worker = new Worker("/guest.js", { type: "module" });
  const send = (request: WatchGuestRequest): Promise<unknown> =>
    new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) =>
        data.error ? reject(new Error(data.error)) : resolve(data.value);
      worker.onerror = (event) => reject(new Error(event.message));
      worker.postMessage(request, "connection" in request ? [request.connection.port] : []);
    });
  return {
    send,
    start: () => send({ connection }),
    async close() {
      runtime.filesystem.revoke(connection);
      await runtime.filesystem.quiesce(connection);
      worker.terminate();
    },
  };
}

async function seed(runtime: Runtime): Promise<void> {
  await runtime.filesystem.mkdirp(project);
  await runtime.filesystem.writeFile(project + "/file", "old");
}

async function rootedDelivery(): Promise<void> {
  const runtime = createRuntime({ filesystem: { mode: "memory", workerURL: "/fs-worker.js" } });
  const fs = runtime.filesystem;
  const guest = guestWorker(runtime);
  const events = deferredLog<FilesystemWatchEvent>();
  const reasons = deferredLog<WatchResyncReason>();
  const entering = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const heldDelivery = Promise.withResolvers<void>();
  const finishDelivery = Promise.withResolvers<void>();
  const heldCancellation = Promise.withResolvers<void>();
  const finishCancellation = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  try {
    await seed(runtime);
    await guest.start();
    const watcher = fs.watch("//parent/./project/", {
      recursive: false,
      resyncOnFirstOpen: true,
      onEvents: async (batch) => {
        for (const event of batch) events.push(event);
        if (batch.some((event) => event.name === "hold-for-cancel")) {
          heldCancellation.resolve();
          await finishCancellation.promise;
        }
        if (!batch.some((event) => event.name === "hold")) return;
        heldDelivery.resolve();
        await finishDelivery.promise;
      },
      onResync: async (reason) => {
        reasons.push(reason);
        if (reason === "initial") {
          entering.resolve();
          await release.promise;
        }
        if (reason === "reconnected") await fs.writeFile(project + "/during-rebind", "1");
      },
      onError: (error) => errors.push(error),
    });
    await watcher.ready;
    await entering.promise;
    await guest.send({ write: 1 });
    check(!events.values.length, "event overlapped initial reconciliation");
    release.resolve();
    const changed = await events.until((event) => event.name === "file" && event.type === "change");
    await fs.move(project + "/file", project + "/renamed");
    const moved = await events.until(
      (event) => event.name === "renamed" && event.type === "rename",
    );
    check(changed.id === moved.id, "rename changed the event identity");

    await guest.send({ touch: "parent" });
    await reasons.until((reason) => reason === "ancestor-changed");
    await guest.send({ touch: "." });
    await reasons.until((reason) => reason === "broad-invalidation");
    await fs.remove(project);
    await reasons.until((reason) => reason === "target-replaced");
    await fs.mkdirp(project + "/nested");
    await fs.writeFile(project + "/nested/hidden", "x");
    await fs.writeFile(project + "/sentinel", "x");
    await events.until((event) => event.name === "sentinel");
    check(
      reasons.values.filter((reason) => reason === "target-replaced").length === 2,
      "target recreation missed",
    );
    check(
      !events.values.some((event) => event.name.includes("/")),
      "nonrecursive watch leaked nested paths",
    );

    await fs.writeFile(project + "/hold", "x");
    await heldDelivery.promise;
    const canceled = new AbortController();
    const abandoned = watcher.rebind({ signal: canceled.signal }).catch((error) => error);
    canceled.abort();
    check((await abandoned) === canceled.signal.reason, "canceled rebind did not reject");
    await watcher.rebind({ reconcile: false });
    await fs.writeFile(project + "/while-draining", "x");
    check(
      !events.values.some((event) => event.name === "while-draining"),
      "rebind overlapped callbacks",
    );
    finishDelivery.resolve();
    check(!reasons.values.includes("reconnected"), "reset barrier emitted reconciliation");
    await fs.writeFile(project + "/after-barrier", "x");
    await events.until((event) => event.name === "after-barrier");
    await watcher.rebind();
    await events.until((event) => event.name === "during-rebind");

    await fs.writeFile(project + "/hold-for-cancel", "x");
    await heldCancellation.promise;
    const cancelBarrier = new AbortController();
    const abandoning = watcher
      .rebind({ reconcile: false, signal: cancelBarrier.signal })
      .catch((error: unknown) => error);
    cancelBarrier.abort();
    check((await abandoning) === cancelBarrier.signal.reason, "cancel did not release the barrier");
    finishCancellation.resolve();
    await reasons.until(
      (reason) =>
        reason === "reconnected" && reasons.values.filter((value) => value === reason).length === 2,
    );
    await fs.writeFile(project + "/after-cancel", "x");
    await events.until((event) => event.name === "after-cancel");
    check(!errors.length, "unexpected rooted delivery error");
    await watcher.dispose();
  } finally {
    release.resolve();
    finishDelivery.resolve();
    finishCancellation.resolve();
    await guest.close();
    await runtime.dispose();
  }
}

async function overflowRecovery(): Promise<void> {
  const runtime = createRuntime({ filesystem: { mode: "memory", workerURL: "/fs-worker.js" } });
  const fs = runtime.filesystem;
  const guest = guestWorker(runtime);
  const freeze = Promise.withResolvers<void>();
  const recovered = Promise.withResolvers<void>();
  const event = Promise.withResolvers<void>();
  const holdEvent = Promise.withResolvers<void>();
  const reasons: WatchResyncReason[] = [];
  try {
    await seed(runtime);
    await fs.mkdirp(project + "/nested");
    await guest.start();
    const watcher = fs.watch(project, {
      resyncOnFirstOpen: true,
      async onEvents(batch) {
        if (!batch.some(({ name }) => name === "nested/after-overflow")) return;
        event.resolve();
        await holdEvent.promise;
      },
      async onResync(reason) {
        reasons.push(reason);
        if (reason === "initial") await freeze.promise;
        if (reason !== "overflow") return;
        await fs.writeFile(project + "/nested/after-overflow", "reconciled");
        recovered.resolve();
      },
      onError: recovered.reject,
    });
    await watcher.ready;
    await guest.send({ write: 129 });
    freeze.resolve();
    await recovered.promise;
    await event.promise;
    check(await guest.send({ overflow: true }), "guest did not receive one overflow and then EOF");
    check(
      reasons[0] === "initial" && reasons.filter((reason) => reason === "overflow").length === 1,
      "overflow recovery reported " + reasons.join(","),
    );

    const disposal = watcher.dispose();
    await fs.writeFile(project + "/while-disposing", "x");
    await disposal;
    check(watcher.dispose() === disposal, "watch cleanup lost its settled barrier");
    holdEvent.resolve();
  } finally {
    freeze.resolve();
    holdEvent.resolve();
    await guest.close();
    await runtime.dispose();
  }
}

async function terminalFailure(): Promise<void> {
  const runtime = createRuntime({ filesystem: { mode: "memory", workerURL: "/fatal-fs.js" } });
  const terminal = Promise.withResolvers<Error>();
  const failures: Error[] = [];
  const retries: unknown[] = [];
  const channel = new BroadcastChannel("test-rooted-watch-worker-failure");
  try {
    const handle = runtime.filesystem.watch(undefined, {
      onEvents() {},
      onResync() {},
      onError: (error) => retries.push(error),
      onTerminal(error) {
        failures.push(error);
        terminal.resolve(error);
      },
    });
    await handle.ready;
    channel.postMessage("fail");
    const error = await terminal.promise;
    check(error.message.includes("rooted watch worker failure"), "unexpected terminal error");
    const disposal = await handle.dispose().catch((reason: unknown) => reason);
    check(disposal === error, "failed filesystem returned a watch closure acknowledgement");
    const rejected = await handle.rebind().catch((reason: unknown) => reason);
    check(rejected === error, "rebind did not preserve the terminal outcome");
    check(failures.length === 1 && retries.length === 0, "fatal worker failure was retried");
  } finally {
    channel.close();
    await runtime.dispose().catch((error: unknown) => {
      if (error !== failures[0]) throw error;
    });
  }
}

async function runtimeDisposal(): Promise<void> {
  const runtime = createRuntime({ filesystem: { mode: "memory", workerURL: "/fs-worker.js" } });
  const errors: Error[] = [];
  const abort = new AbortController();
  const pending = runtime.filesystem.watch("/", {
    onEvents() {},
    onResync() {},
    signal: abort.signal,
  });
  abort.abort();
  try {
    check(
      (await pending.ready.catch((error: unknown) => error)) === abort.signal.reason,
      "startup abort did not reject ready",
    );
    await pending.dispose();
    const watcher = runtime.filesystem.watch("/", {
      onEvents() {},
      onResync() {},
      onTerminal: (error) => errors.push(error),
    });
    await watcher.ready;
    await runtime.dispose();
    check(errors.length === 1, "runtime disposal did not join terminal notification");
    check(
      (await watcher.rebind().catch((error: unknown) => error)) === errors[0],
      "disposed watch accepted rebind",
    );
  } finally {
    await runtime.dispose();
  }
}

async function reentrantBarriers(): Promise<void> {
  const runtime = createRuntime({ filesystem: { mode: "memory", workerURL: "/fs-worker.js" } });
  const fs = runtime.filesystem;
  const asyncCall = FilesystemClient.prototype.asyncCall;
  const errors: unknown[] = [];
  let failClose = true;
  FilesystemClient.prototype.asyncCall = function (operation, ...args) {
    if (operation !== "watchClose" || !failClose) return asyncCall.call(this, operation, ...args);
    failClose = false;
    return Promise.reject(requestMemoryExhausted());
  };
  try {
    await seed(runtime);
    const rebound = Promise.withResolvers<void>();
    const reconciled = Promise.withResolvers<void>();
    const disposed = Promise.withResolvers<void>();
    const shutdown = Promise.withResolvers<void>();
    const watcher = fs.watch(project, {
      async onEvents(batch) {
        if (batch.some((event) => event.name === "rebind")) {
          await Promise.all([watcher.rebind(), watcher.rebind({ reconcile: false })]);
          rebound.resolve();
        }
        if (batch.some((event) => event.name === "shutdown")) {
          await runtime.dispose();
          shutdown.resolve();
        }
      },
      onResync(reason) {
        if (reason === "reconnected") reconciled.resolve();
      },
      onError: (error) => errors.push(error),
      backoffMs: [0],
    });
    const selfClosing = fs.watch(project, {
      async onEvents(batch) {
        if (!batch.some((event) => event.name === "dispose")) return;
        await selfClosing.dispose();
        disposed.resolve();
      },
      onResync() {},
    });
    await Promise.all([watcher.ready, selfClosing.ready]);
    await fs.writeFile(project + "/rebind", "x");
    await rebound.promise;
    await reconciled.promise;
    check(!failClose && errors.length === 1, "transient close did not recover");
    await fs.writeFile(project + "/dispose", "x");
    await disposed.promise;
    await fs.writeFile(project + "/shutdown", "x");
    await shutdown.promise;
  } finally {
    FilesystemClient.prototype.asyncCall = asyncCall;
    await runtime.dispose();
  }
}

async function closedTransport(): Promise<void> {
  const fs = new SharedFilesystem({ mode: "memory", workerURL: "/fs-worker.js" });
  try {
    const watcher = fs.watch("/");
    await watcher.ready;
    closeRequestMemory(fs.client.connection.requests);
    const failure = await watcher.dispose().catch((error: unknown) => error);
    check(
      failure instanceof FilesystemTransportError,
      "unacknowledged watch disposal reported success",
    );
    check(fs.state.status === "ready", "watch disposal required runtime shutdown");
  } finally {
    await fs.dispose();
  }
}

async function concurrentShutdown(): Promise<void> {
  const runtime = createRuntime({ filesystem: { mode: "memory", workerURL: "/fs-worker.js" } });
  const asyncCall = FilesystemClient.prototype.asyncCall;
  let connection: FilesystemConnection | undefined;
  FilesystemClient.prototype.asyncCall = function (operation, ...args) {
    if (operation === "watchOpen") connection = this.connection;
    return asyncCall.call(this, operation, ...args);
  };
  try {
    const watcher = runtime.filesystem.watch("/");
    await watcher.ready;
    check(connection, "watch did not open a service request transport");
    closeRequestMemory(connection.requests);
    const watchDisposal = watcher.dispose().catch((error: unknown) => error);
    const runtimeDisposal = runtime.dispose();
    void runtimeDisposal.catch(() => {});
    check(
      (await watchDisposal) instanceof FilesystemTransportError,
      "runtime disposal masked an unacknowledged watch close",
    );
    await runtimeDisposal;
  } finally {
    FilesystemClient.prototype.asyncCall = asyncCall;
    await runtime.dispose();
  }
}

let attached: Runtime | undefined;
let attachment: FilesystemWatchHandle | undefined;
const sharedEvents = deferredLog<FilesystemWatchEvent>();
const sharedReasons = deferredLog<WatchResyncReason>();

async function openAttached(name: string, owner: boolean): Promise<void> {
  const runtime = createRuntime({
    filesystem: { mode: "fast", whenBusy: "attach", name, workerURL: "/fs-worker.js" },
  });
  attached = runtime;
  if (owner) await seed(runtime);
  const fs = runtime.filesystem;
  attachment = fs.watch(project, {
    onEvents: (batch) => batch.forEach((event) => sharedEvents.push(event)),
    async onResync(reason) {
      if (reason === "reconnected") await fs.writeFile(project + "/after-handoff", "reconciled");
      sharedReasons.push(reason);
    },
  });
  await attachment.ready;
}

async function writeAttached(name: string): Promise<void> {
  await attached!.filesystem.writeFile(project + "/" + name, "peer event");
}

async function rebindAttached(): Promise<void> {
  await attachment!.rebind({ reconcile: false });
}

async function expectAttachedEvent(name: string): Promise<void> {
  await sharedEvents.until((event) => event.name === name);
}

async function expectAttachedRecovery(): Promise<void> {
  await sharedReasons.until((reason) => reason === "reconnected");
  await expectAttachedEvent("after-handoff");
  check(
    !sharedReasons.values.includes("overflow"),
    "handoff reported " + sharedReasons.values.join(","),
  );
  check(
    new TextDecoder().decode(await attached!.filesystem.readFile(project + "/file")) === "old",
    "handoff lost the watched filesystem contents",
  );
}

async function closeAttached(): Promise<void> {
  await attached?.dispose();
}

/** @browserEntry Invoked by the browser runner inside each page. */
export const rootedWatchCases = {
  rootedDelivery,
  overflowRecovery,
  terminalFailure,
  runtimeDisposal,
  reentrantBarriers,
  closedTransport,
  concurrentShutdown,
  openAttached,
  writeAttached,
  rebindAttached,
  expectAttachedEvent,
  expectAttachedRecovery,
  closeAttached,
};
