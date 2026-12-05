import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import type { WatchBatch as GuestBatch } from "../core/filesystem.js";
import type { WatchBatch } from "../vfs/types.js";
import {
  createWatchKernel,
  createWatchTestScope,
  writeThrough,
  type WatchGuestWorker,
} from "./fixtures/watch-kernel.js";
import type { WatchGuestBatch } from "./fixtures/watch-kernel-guest.js";
import { settleWatches } from "./fixtures/watch-vfs.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const scope = createWatchTestScope();
afterEach(() => scope.dispose());
const vfs = () => scope.vfs();
const kernel = () => scope.kernel();

const events = (batch: GuestBatch) => batch.events;

async function guestValue(
  guest: WatchGuestWorker,
  request: Parameters<WatchGuestWorker["call"]>[0],
) {
  const reply = await guest.call(request);
  if (!reply.ok) throw new Error(`guest ${request.op} failed with errno ${reply.errno}`);
  return reply.value;
}

/** Wait until the guest's watch word moves, then read `id`. */
async function guestRead(
  guest: WatchGuestWorker,
  id: number,
  from: number,
): Promise<WatchGuestBatch> {
  await guestValue(guest, { op: "wait", from, timeout: 2000 });
  const batch = await guestValue(guest, { op: "read", id });
  return batch as WatchGuestBatch;
}

async function nextBatch(iterator: AsyncIterator<WatchBatch>): Promise<WatchBatch> {
  const result = await iterator.next();
  if (result.done) throw new Error("watch ended");
  return result.value;
}

test("a content commit before rename keeps its old name and later writes use the moved name", () => {
  const fs = vfs();
  const w = fs.watches;
  fs.writeFile("/a", new Uint8Array([1]));
  const handle = fs.lookupHandle("/a")!;
  fs.retain(handle);
  const id = w.open(fs.preopen("/"), true, 0);
  expect(fs.write(handle, [new Uint8Array([2])], 0)).toBe(1);
  expect(fs.rename(fs.resolveAbsolute("/a"), fs.resolveAbsolute("/b"))).toBe(0);
  settleWatches(w);
  const before = events(w.read(id));
  expect(before).toContainEqual(expect.objectContaining({ type: "change", name: "a" }));
  expect(before).not.toContainEqual(expect.objectContaining({ type: "change", name: "b" }));
  expect(before).toContainEqual(expect.objectContaining({ type: "rename", name: "a" }));
  expect(before).toContainEqual(expect.objectContaining({ type: "rename", name: "b" }));
  expect(fs.write(handle, [new Uint8Array([3])], 0)).toBe(1);
  settleWatches(w);
  expect(events(w.read(id))).toContainEqual(expect.objectContaining({ type: "change", name: "b" }));
  w.close(id);
});

test("5000 create and remove cycles of a reused name keep delivering", () => {
  const fs = vfs();
  const w = fs.watches;
  const id = w.open(fs.preopen("/"), true, 0);
  for (let turn = 0; turn < 5000; turn++) {
    fs.writeFile("/reused", new Uint8Array([turn & 0xff]));
    settleWatches(w);
    expect(events(w.read(id))).toContainEqual(
      expect.objectContaining({ type: "rename", name: "reused" }),
    );
    expect(fs.remove("/reused")).toBe(true);
    settleWatches(w);
    expect(events(w.read(id))).toEqual([
      expect.objectContaining({ type: "rename", name: "reused" }),
    ]);
  }
  w.close(id);
}, 30000);

test("moving a populated subtree into and out of scope updates future names", () => {
  const fs = vfs();
  const w = fs.watches;
  fs.mkdirp("/inside");
  for (let at = 0; at < 500; at++) fs.writeFile(`/outside/sub/${at}`, new Uint8Array([1]));
  const inside = fs.lookupHandle("/inside")!;
  fs.retain(inside);
  const id = w.open(inside, true, 0);
  expect(fs.rename(fs.resolveAbsolute("/outside/sub"), fs.resolveAbsolute("/inside/moved"))).toBe(
    0,
  );
  settleWatches(w);
  expect(events(w.read(id))).toContainEqual(
    expect.objectContaining({ type: "rename", name: "moved" }),
  );
  fs.writeFile("/inside/moved/0", new Uint8Array([2]));
  settleWatches(w);
  expect(events(w.read(id))).toContainEqual(
    expect.objectContaining({ type: "change", name: "moved/0" }),
  );
  expect(fs.rename(fs.resolveAbsolute("/inside/moved"), fs.resolveAbsolute("/outside/again"))).toBe(
    0,
  );
  settleWatches(w);
  expect(events(w.read(id))).toContainEqual(
    expect.objectContaining({ type: "rename", name: "moved" }),
  );
  fs.writeFile("/outside/again/0", new Uint8Array([3]));
  settleWatches(w);
  expect(events(w.read(id))).toEqual([]);
  w.close(id);
});

test("a change beyond a watch's byte bound overflows it without failing the committed write", async () => {
  const k = await kernel();
  const page = k.page();
  const name = "/" + "x".repeat(80);
  await writeThrough(page, name, new Uint8Array([1]));
  const root = await k.engine.openRoot("/");
  const subscription = (maxQueuedBytes?: number) =>
    k.engine.watches
      .subscribe({
        mountId: root.mountId,
        driver: k.driver,
        rootInode: root.rootInode,
        recursive: false,
        ...(maxQueuedBytes === undefined ? {} : { maxQueuedBytes }),
      })
      .iterable[Symbol.asyncIterator]();
  const bounded = subscription(64);
  await writeThrough(page, name, new Uint8Array([9]));
  expect((await page.readFile(name)).bytes).toEqual(new Uint8Array([9]));
  expect(await nextBatch(bounded)).toEqual({ kind: "gap", reason: "overflow" });
  await bounded.return?.();
  const fresh = subscription();
  await writeThrough(page, name, new Uint8Array([10]));
  const batch = await nextBatch(fresh);
  if (batch.kind !== "changes") throw new Error(`expected changes, got ${batch.kind}`);
  expect(batch.changes.map((change) => new TextDecoder().decode(change.path))).toContain(
    name.slice(1),
  );
  await fresh.return?.();
  await root.close();
  expect(k.subscriptions()).toBe(0);
});

test("an unread watch overflows at its batch bound, never failing namespace mutations", async () => {
  const k = await kernel();
  const page = k.page();
  const root = await k.engine.openRoot("/");
  const iterator = k.engine.watches
    .subscribe({
      mountId: root.mountId,
      driver: k.driver,
      rootInode: root.rootInode,
      recursive: true,
      maxQueuedBatches: 8,
    })
    .iterable[Symbol.asyncIterator]();
  for (let at = 0; at < 200; at++) await writeThrough(page, `/created${at}`, new Uint8Array([at]));
  expect(await nextBatch(iterator)).toEqual({ kind: "gap", reason: "overflow" });
  await writeThrough(page, "/after-overflow", new Uint8Array([7]));
  expect((await page.readFile("/after-overflow")).bytes).toEqual(new Uint8Array([7]));
  expect((await page.readFile("/created199")).bytes).toEqual(new Uint8Array([199]));
  // Whatever is still queued fits the bound; once read, the stream continues.
  let queued = 0;
  let pending = iterator.next();
  while (await Promise.race([pending, Bun.sleep(50).then(() => undefined)])) {
    queued++;
    pending = iterator.next();
  }
  expect(queued).toBeLessThanOrEqual(8);
  await writeThrough(page, "/final", new Uint8Array([8]));
  const final: WatchBatch | undefined = (await pending).value;
  if (final?.kind !== "changes") throw new Error(`expected changes, got ${final?.kind}`);
  expect(final.changes.map((change) => new TextDecoder().decode(change.path))).toContain("final");
  await iterator.return?.();
  await root.close();
  expect(k.subscriptions()).toBe(0);
});

test("dispatcher shutdown releases every guest watch subscription", async () => {
  const k = await createWatchKernel();
  try {
    const guest = await k.spawn();
    const id = Number(await guestValue(guest, { op: "open", path: "/", recursive: true }));
    const from = Number(await guestValue(guest, { op: "seq" }));
    await writeThrough(k.page(), "/before-dispose", new Uint8Array([1]));
    const batch = await guestRead(guest, id, from);
    expect(batch.events).toContainEqual(expect.objectContaining({ name: "before-dispose" }));
    expect(k.subscriptions()).toBe(1);
  } finally {
    await k.close();
  }
  expect(k.subscriptions()).toBe(0);
}, 10000);

test("reaping a process with unread watch events releases them while a peer keeps delivering", async () => {
  const k = await kernel();
  const a = await k.spawn();
  const b = await k.spawn();
  const watchA = Number(await guestValue(a, { op: "open", path: "/" }));
  const watchB = Number(await guestValue(b, { op: "open", path: "/" }));
  expect(k.subscriptions()).toBe(2);
  let from = Number(await guestValue(b, { op: "seq" }));
  await guestValue(b, { op: "write", path: "/held", byte: 1 });
  a.worker.terminate();
  await a.stopped;
  await k.exit(a.connection.pid);
  expect(k.subscriptions()).toBe(1);
  expect(watchA).toBeGreaterThan(0);
  const batch = await guestRead(b, watchB, from);
  expect(batch.events).toContainEqual(expect.objectContaining({ name: "held" }));
  for (let turn = 0; turn < 16; turn++) {
    from = Number(await guestValue(b, { op: "seq" }));
    await guestValue(b, { op: "write", path: "/held", byte: turn });
    const next = await guestRead(b, watchB, from);
    expect(next.events).toEqual([{ type: "change", name: "held" }]);
  }
  await guestValue(b, { op: "close", id: watchB });
  expect(k.subscriptions()).toBe(0);
}, 10000);
