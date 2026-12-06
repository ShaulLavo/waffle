import { afterEach, expect, test } from "bun:test";
import { SharedFilesystem, type SharedFilesystemState } from "../browser/shared-fs.js";
import { Errno } from "../vfs/errno.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Every rejection nothing handled while the test runs. */
function unhandledRejections(): unknown[] {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  cleanups.push(() => process.off("unhandledRejection", record));
  return unhandled;
}

/** Let a rejection nothing handled be reported. */
const reported = () => Bun.sleep(1);

interface RecordedCall {
  readonly id: number;
  readonly method: string;
}

interface DeferredReply {
  readonly event: MessageEvent;
  readonly deliver: () => void;
}

/** Real filesystem worker wrapped to record objectCall RPCs and optionally delay or hook RPCs. */
function createRecordingWorker() {
  const real = new Worker(new URL("../browser/fs-worker.ts", import.meta.url), {
    type: "module",
    name: "waffle-fs-recording",
  });
  const calls: RecordedCall[] = [];
  const heldMethods = new Set<string>();
  const heldIds = new Map<number, string>();
  const deferredByMethod = new Map<
    string,
    ReturnType<typeof Promise.withResolvers<DeferredReply>>
  >();
  let onWatchPost: (() => void) | undefined;
  const slotFor = (method: string) => {
    let slot = deferredByMethod.get(method);
    if (!slot) {
      slot = Promise.withResolvers<DeferredReply>();
      deferredByMethod.set(method, slot);
    }
    return slot;
  };
  const recordCall = (message: unknown) => {
    if (typeof message !== "object" || message === null || !("type" in message)) return;
    const req = message as {
      readonly id?: number;
      readonly type?: string;
      readonly method?: string;
    };
    if (req.type !== "objectCall" || typeof req.id !== "number" || typeof req.method !== "string") {
      return;
    }
    calls.push({ id: req.id, method: req.method });
    if (heldMethods.delete(req.method)) heldIds.set(req.id, req.method);
    if (req.method !== "watch") return;
    const hook = onWatchPost;
    onWatchPost = undefined;
    hook?.();
  };
  const wrapper = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null as ((event: ErrorEvent) => void) | null,
    onmessageerror: null as ((event: MessageEvent) => void) | null,
    postMessage(message: unknown, transfer?: Transferable[]) {
      recordCall(message);
      if (transfer) real.postMessage(message, transfer);
      else real.postMessage(message);
    },
    terminate() {
      real.terminate();
    },
  };
  real.onmessage = (event: MessageEvent) => {
    const data = event.data as { readonly id?: number } | null;
    const heldMethod = data && typeof data.id === "number" ? heldIds.get(data.id) : undefined;
    if (heldMethod !== undefined) {
      heldIds.delete(data!.id!);
      slotFor(heldMethod).resolve({
        event,
        deliver: () => wrapper.onmessage?.(event),
      });
      return;
    }
    wrapper.onmessage?.(event);
  };
  real.onerror = (event: ErrorEvent) => wrapper.onerror?.(event);
  real.onmessageerror = (event: MessageEvent) => wrapper.onmessageerror?.(event);
  return {
    worker: () => wrapper as unknown as Worker,
    calls,
    holdNextReply(method: string, hook?: () => void) {
      deferredByMethod.delete(method);
      heldMethods.add(method);
      if (method === "watch") onWatchPost = hook;
    },
    waitForHeldReply(method: string): Promise<DeferredReply> {
      return slotFor(method).promise;
    },
  };
}

test("an async state observer that rejects leaves no unhandled rejection", async () => {
  const unhandled = unhandledRejections();
  const seen: SharedFilesystemState["status"][] = [];
  const filesystem = new SharedFilesystem({
    storage: "memory",
    onStateChange: async (state) => {
      seen.push(state.status);
      throw new Error(`observer of ${state.status}`);
    },
  });
  cleanups.push(() => filesystem.dispose());
  await filesystem.ready();
  await filesystem.dispose();
  await reported();
  expect(seen).toEqual(["ready", "disposed"]);
  expect(unhandled).toEqual([]);
});

test("aborting a watch whose open failed leaves no unhandled rejection", async () => {
  const unhandled = unhandledRejections();
  const recorded = createRecordingWorker();
  const filesystem = new SharedFilesystem({ storage: "memory", worker: recorded.worker });
  cleanups.push(() => filesystem.dispose());
  await filesystem.ready();
  const root = await filesystem.root("/");
  await root.close();
  recorded.calls.length = 0;
  const controller = new AbortController();
  const watch = root.watch({ signal: controller.signal })[Symbol.asyncIterator]();
  // The failed open is the read's to report.
  expect(await watch.next().catch((error: unknown) => error)).toMatchObject({
    errno: Errno.EBADF,
  });
  controller.abort();
  await reported();
  expect(await watch.return?.()).toEqual({ done: true, value: undefined });
  expect(await watch.next()).toEqual({ done: true, value: undefined });
  expect(recorded.calls.map((call) => call.method)).toEqual(["watch"]);
  expect(unhandled).toEqual([]);
});

test("aborting or returning an unopened watch sends no RPCs and leaves no unhandled rejection", async () => {
  const unhandled = unhandledRejections();
  const recorded = createRecordingWorker();
  const filesystem = new SharedFilesystem({ storage: "memory", worker: recorded.worker });
  cleanups.push(() => filesystem.dispose());
  await filesystem.ready();
  const openRoot = await filesystem.root("/");
  cleanups.push(() => openRoot.close());
  const closedRoot = await filesystem.root("/");
  await closedRoot.close();
  recorded.calls.length = 0;
  const returned = openRoot.watch()[Symbol.asyncIterator]();
  expect(await returned.return?.()).toEqual({ done: true, value: undefined });
  expect(await returned.next()).toEqual({ done: true, value: undefined });
  const controller = new AbortController();
  const aborted = closedRoot.watch({ signal: controller.signal })[Symbol.asyncIterator]();
  controller.abort();
  await reported();
  expect(await aborted.next()).toEqual({ done: true, value: undefined });
  expect(recorded.calls).toEqual([]);
  expect(unhandled).toEqual([]);
});

test("reentered return during watch send waits for open and sends one return RPC", async () => {
  const unhandled = unhandledRejections();
  const recorded = createRecordingWorker();
  const filesystem = new SharedFilesystem({ storage: "memory", worker: recorded.worker });
  cleanups.push(() => filesystem.dispose());
  await filesystem.ready();
  const root = await filesystem.root("/");
  cleanups.push(() => root.close());
  recorded.calls.length = 0;
  const watch = root.watch()[Symbol.asyncIterator]();
  let reentered: Promise<IteratorResult<unknown>> | undefined;
  let reenteredSettled = false;
  recorded.holdNextReply("watch", () => {
    reentered = watch.return?.().then((result) => {
      reenteredSettled = true;
      return result;
    });
  });
  recorded.holdNextReply("return");
  const reading = watch.next();
  const watchReply = await recorded.waitForHeldReply("watch");
  await reported();
  expect(reentered).toBeDefined();
  expect(reenteredSettled).toBe(false);
  watchReply.deliver();
  const returnReply = await recorded.waitForHeldReply("return");
  await reported();
  expect(reenteredSettled).toBe(false);
  returnReply.deliver();
  expect(await Promise.all([reentered, reading])).toEqual([
    { done: true, value: undefined },
    { done: true, value: undefined },
  ]);
  expect(recorded.calls.map((call) => call.method)).toEqual(["watch", "return"]);
  expect(unhandled).toEqual([]);
});

test("concurrent abort, returns, and reads during a delayed open wait for one return RPC", async () => {
  const unhandled = unhandledRejections();
  const recorded = createRecordingWorker();
  const filesystem = new SharedFilesystem({ storage: "memory", worker: recorded.worker });
  cleanups.push(() => filesystem.dispose());
  await filesystem.ready();
  const root = await filesystem.root("/");
  cleanups.push(() => root.close());
  recorded.calls.length = 0;
  const controller = new AbortController();
  const watch = root.watch({ signal: controller.signal })[Symbol.asyncIterator]();
  recorded.holdNextReply("watch");
  recorded.holdNextReply("return");
  const settled = [false, false, false, false];
  const track = <T>(promise: Promise<T> | undefined, index: number) =>
    promise?.then((value) => {
      settled[index] = true;
      return value;
    });
  const firstRead = track(watch.next(), 0);
  const watchReply = await recorded.waitForHeldReply("watch");
  controller.abort();
  const firstReturn = track(watch.return?.(), 1);
  const secondReturn = track(watch.return?.(), 2);
  const laterRead = track(watch.next(), 3);
  await reported();
  expect(settled).toEqual([false, false, false, false]);
  watchReply.deliver();
  const returnReply = await recorded.waitForHeldReply("return");
  await reported();
  expect(settled).toEqual([false, false, false, false]);
  returnReply.deliver();
  expect(await Promise.all([firstRead, firstReturn, secondReturn, laterRead])).toEqual([
    { done: true, value: undefined },
    { done: true, value: undefined },
    { done: true, value: undefined },
    { done: true, value: undefined },
  ]);
  expect(recorded.calls.map((call) => call.method)).toEqual(["watch", "return"]);
  expect(unhandled).toEqual([]);
});
