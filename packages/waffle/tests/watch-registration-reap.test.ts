import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { revokeVfsIdentity } from "../vfs/runtime-bridge.js";
import { createWatchKernel, writeThrough, type WatchKernel } from "./fixtures/watch-kernel.js";
import type { WatchGuestBatch } from "./fixtures/watch-kernel-guest.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function kernel(): Promise<WatchKernel> {
  const created = await createWatchKernel();
  cleanup.push(() => created.close());
  return created;
}

/** Reap `pid` from inside the kernel's next watch registration, at `phase`. */
function reapDuring(k: WatchKernel, phase: "resolution" | "subscription", pid: number) {
  const state = { reaped: false };
  if (phase === "resolution") {
    const getattr = k.driver.getattr.bind(k.driver);
    k.driver.getattr = async (...args) => {
      k.driver.getattr = getattr;
      await k.exit(pid);
      state.reaped = true;
      return getattr(...args);
    };
    return state;
  }
  const subscribe = k.engine.watches.subscribe.bind(k.engine.watches);
  k.engine.watches.subscribe = (options) => {
    k.engine.watches.subscribe = subscribe;
    const subscription = subscribe(options);
    expect(k.subscriptions()).toBe(1);
    // Exit marks the process dead synchronously, before registration resumes.
    void k.exit(pid);
    state.reaped = true;
    return subscription;
  };
  return state;
}

for (const phase of ["resolution", "subscription"] as const) {
  test(`watch registration cannot outlive an owner reaped during ${phase}`, async () => {
    const k = await kernel();
    const guest = await k.spawn();
    // Resolve and retain the guest's root handle first, so only registration remains.
    const warm = await guest.call({ op: "open", path: "/" });
    await guest.call({ op: "close", id: Number(warm.ok && warm.value) });
    const state = reapDuring(k, phase, guest.connection.pid);
    expect(await guest.call({ op: "open", path: "/", recursive: true })).toMatchObject({
      ok: false,
    });
    expect(state.reaped).toBe(true);
    expect(k.subscriptions()).toBe(0);
    const live = await k.spawn();
    const opened = await live.call({ op: "open", path: "/" });
    expect(opened.ok).toBe(true);
    expect(k.subscriptions()).toBe(1);
    await live.call({ op: "close", id: Number(opened.ok && opened.value) });
    expect(k.subscriptions()).toBe(0);
  }, 5000);
}

test("disposing the page filesystem stops a pending page watch", async () => {
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  });
  let closed = 0;
  const batches: unknown[] = [];
  const watch = fs.watch("/", {
    onBatch: (batch) => batches.push(batch),
    onClose: () => closed++,
  });
  await fs.writeFile("/before", new Uint8Array([1]));
  await fs.dispose();
  await watch.closed;
  expect(closed).toBe(1);
  watch.close();
  expect(closed).toBe(1);
});

test("a force-terminated guest's watches return the kernel to zero subscriptions", async () => {
  const k = await kernel();
  const page = k.page();
  await writeThrough(page, "/a", new Uint8Array([1]));
  const guest = await k.spawn();
  const opened = await guest.call({ op: "open", path: "/" });
  if (!opened.ok) throw new Error("open failed");
  const id = Number(opened.value);
  expect(id).toBe(1);
  expect(k.subscriptions()).toBe(1);
  const seq = await guest.call({ op: "seq" });
  if (!seq.ok) throw new Error("seq failed");
  await writeThrough(page, "/a", new Uint8Array([2]));
  await guest.call({ op: "wait", from: Number(seq.value), timeout: 2000 });
  const read = await guest.call({ op: "read", id });
  if (!read.ok) throw new Error("read failed");
  expect((read.value as WatchGuestBatch).events).toEqual([{ type: "change", name: "a" }]);
  revokeVfsIdentity(guest.connection);
  expect(await guest.call({ op: "read", id })).toEqual({ ok: false, errno: 11 });
  guest.worker.terminate();
  await guest.stopped;
  expect(k.subscriptions()).toBe(1);
  await k.exit(guest.connection.pid);
  expect(k.subscriptions()).toBe(0);
}, 10000);
