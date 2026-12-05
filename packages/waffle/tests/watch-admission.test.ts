import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { createWatchTestScope, writeThrough } from "./fixtures/watch-kernel.js";
import { OVERFLOW, guestWatches, settleWatches } from "./fixtures/watch-vfs.js";
import type { TestVfs } from "./vfs-test-fs.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const empty = new Uint8Array();
const scope = createWatchTestScope();
afterEach(() => scope.dispose());
const vfs = () => scope.vfs();
const kernel = () => scope.kernel();

function retained(fs: TestVfs, path: string): number {
  const handle = fs.lookupHandle(path, true);
  if (handle === undefined) throw new Error(`missing fixture node ${path}`);
  fs.retain(handle);
  return handle;
}

test("4094 unrelated identities never refuse repeated small file watches", () => {
  const fs = vfs();
  const w = fs.watches;
  fs.writeFile("/target", empty);
  for (let index = 0; index < 4094; index++) fs.writeFile(`/unrelated/${index}`, empty);
  const target = retained(fs, "/target");
  for (let attempt = 0; attempt < 3; attempt++) {
    const id = w.open(target, false, 0);
    expect(w.read(id)).toEqual({ kind: "events", events: [] });
    w.close(id);
  }
  expect(fs.remove("/unrelated/0")).toBe(true);
  const id = w.open(target, false, 0);
  expect(w.read(id)).toEqual({ kind: "events", events: [] });
  w.close(id);
}, 30000);

test("16385 names for one file admit its watch; a directory watch overflows past the alias bound", () => {
  const fs = vfs();
  const w = fs.watches;
  fs.writeFile("/target", new Uint8Array(1));
  for (let index = 1; index < 16385; index++)
    expect(fs.link(fs.resolveAbsolute("/target"), fs.resolveAbsolute(`/alias${index}`))).toBe(0);
  const target = retained(fs, "/target");
  const file = w.open(target, false, 0);
  const directory = w.open(fs.preopen("/"), false, 0);
  expect(fs.write(target, [new Uint8Array([1])], 0)).toBe(1);
  settleWatches(w);
  expect(w.read(file).events).toEqual([expect.objectContaining({ type: "change", name: null })]);
  expect(w.read(directory).kind).toBe("overflow");
  w.close(file);
  w.close(directory);
  expect(fs.remove("/alias1")).toBe(true);
  const again = w.open(target, false, 0);
  expect(fs.write(target, [new Uint8Array([2])], 0)).toBe(1);
  settleWatches(w);
  expect(w.read(again).events).toEqual([expect.objectContaining({ type: "change", name: null })]);
  w.close(again);
}, 60000);

test("subscriptions beyond 128 across processes stay owned and are released per process", async () => {
  const k = await kernel();
  const owners = [await k.spawn(), await k.spawn()];
  const ids: number[][] = [[], []];
  for (let index = 0; index < 128; index++) {
    const owner = index % 2;
    const reply = await owners[owner]!.call({ op: "open", path: "/" });
    if (!reply.ok) throw new Error(`open ${index} failed with ${reply.errno}`);
    ids[owner]!.push(Number(reply.value));
  }
  expect(k.subscriptions()).toBe(128);
  const over = await owners[1]!.call({ op: "open", path: "/" });
  expect(over.ok).toBe(true);
  expect(k.subscriptions()).toBe(129);
  // Ids are per process: the other process cannot read or close them.
  expect(await owners[1]!.call({ op: "read", id: ids[0]![0]! })).toEqual({ ok: false, errno: 8 });
  expect(await owners[1]!.call({ op: "close", id: ids[0]![0]! })).toMatchObject({ ok: true });
  expect(k.subscriptions()).toBe(129);
  await owners[0]!.call({ op: "close", id: ids[0]![0]! });
  await owners[0]!.call({ op: "close", id: ids[0]![0]! });
  expect(k.subscriptions()).toBe(128);
  const replacement = await owners[0]!.call({ op: "open", path: "/" });
  expect(replacement.ok && Number(replacement.value)).toBeGreaterThan(ids[0]!.at(-1)!);
  expect(k.subscriptions()).toBe(129);
  await k.exit(owners[0]!.connection.pid);
  expect(k.subscriptions()).toBe(65);
  await k.exit(owners[1]!.connection.pid);
  expect(k.subscriptions()).toBe(0);
  const fresh = await k.spawn();
  expect((await fresh.call({ op: "open", path: "/" })).ok).toBe(true);
  expect(k.subscriptions()).toBe(1);
}, 20000);

test("queue overflow affects only its slow watch while others receive every record", () => {
  const fs = vfs();
  const w = fs.watches;
  for (let index = 0; index < 129; index++) fs.writeFile(`/file${index}`, empty);
  const root = fs.preopen("/");
  const slow = w.open(root, false, 0);
  const fast = w.open(root, false, 0);
  const boundary = w.open(root, false, 0);
  for (let index = 0; index < 129; index++) {
    fs.writeFile(`/file${index}`, new Uint8Array([1]));
    settleWatches(w);
    expect(w.read(fast).events).toEqual([
      expect.objectContaining({ type: "change", name: `file${index}` }),
    ]);
    if (index === 127) expect(w.read(boundary).events).toHaveLength(128);
  }
  expect(w.read(slow)).toEqual({ kind: "overflow", events: [] });
  fs.writeFile("/after-overflow", empty);
  settleWatches(w);
  expect(w.read(fast).events).toContainEqual(
    expect.objectContaining({ type: "rename", name: "after-overflow" }),
  );
  for (const id of [slow, fast, boundary]) w.close(id);
});

test("after an overflow a fresh watch starts clean while the old one ends with its overflow", () => {
  const h = guestWatches();
  scope.add(() => h.fs.close());
  const old = h.guest.open(h.descriptor("/dir")).id;
  for (let index = 0; index <= 128; index++) h.write(`/dir/f${index}`);
  const fresh = h.guest.open(h.descriptor("/dir")).id;
  expect(h.guest.read(fresh).errno).toBe(6);
  expect(h.guest.read(old).records).toEqual([{ type: OVERFLOW, name: null }]);
  expect(h.guest.read(old)).toMatchObject({ errno: 0, length: 0 });
  h.write("/dir/a", 2);
  expect(h.guest.drain(fresh).records).toEqual([{ type: 1, name: "a" }]);
  expect(h.guest.close(old)).toBe(0);
  expect(h.guest.close(fresh)).toBe(0);
});

test("refused registrations leave no kernel subscription behind", async () => {
  const k = await kernel();
  const page = k.page();
  await writeThrough(page, "/gone", empty);
  await page.mkdir("/locked", 0o755);
  const guest = await k.spawn();
  const first = await guest.call({ op: "open", path: "/gone" });
  if (!first.ok) throw new Error("open failed");
  await guest.call({ op: "close", id: Number(first.value) });
  await page.unlink("/gone");
  expect(await guest.call({ op: "open", path: "/gone" })).toEqual({ ok: false, errno: 44 });
  await page.chmod("/locked", 0o300);
  expect(await guest.call({ op: "open", path: "/locked" })).toEqual({ ok: false, errno: 2 });
  expect(k.subscriptions()).toBe(0);
  const live = await guest.call({ op: "open", path: "/" });
  expect(live.ok).toBe(true);
  expect(k.subscriptions()).toBe(1);
});

test("an unlinked node refuses new watches but an existing identity watch still changes", () => {
  const fs = vfs();
  const w = fs.watches;
  fs.writeFile("/target", new Uint8Array(1));
  const handle = retained(fs, "/target");
  const target = w.open(handle, false, 0);
  expect(fs.remove("/target")).toBe(true);
  settleWatches(w);
  expect(w.read(target).events).toContainEqual(
    expect.objectContaining({ type: "rename", name: null }),
  );
  expect(() => w.open(handle, false, 0)).toThrow(expect.objectContaining({ errno: 44 }));
  expect(fs.resize(handle, 4, true)).toBe(0);
  settleWatches(w);
  expect(w.read(target).events).toContainEqual(
    expect.objectContaining({ type: "change", name: null }),
  );
  w.close(target);
});
