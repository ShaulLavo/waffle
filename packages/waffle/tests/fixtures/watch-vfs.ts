import { expect } from "bun:test";
import { FilesystemError, type WatchFileSystem } from "../../core/filesystem.js";
import type { Resource } from "../../core/descriptors.js";
import { RIGHTS_ALL } from "../../core/rights.js";
import { Wasi } from "../../core/wasi.js";
import { wakeVfsLaneLost } from "../../vfs/runtime-bridge.js";
import { TestVfs } from "../vfs-test-fs.js";
import { watchGuest, watchGuestModule } from "./watch-guest.js";

export const RECURSIVE = 1;
export const CHANGE = 1;
export const RENAME = 2;
export const OVERFLOW = 3;
const EAGAIN = 6;

export interface GuestWatchHooks {
  /** Runs after a service open returns, before the guest sees the id. */
  afterOpen?(): void;
  /** Runs after a service read or drain returns, before the guest copies its records. */
  duringRead?(): void;
}

/**
 * Wait until every watch delivery of earlier commits on this lane has reached the kernel's guest
 * queues. The kernel handles each request after the previous one's delivery settles, so closing
 * an id no watch uses is a side-effect-free round trip that orders after them.
 */
export function settleWatches(watches: WatchFileSystem): void {
  watches.close(0);
}

/**
 * A synchronous guest process over the real VFS (`TestVfs`) with the real WASI watch imports.
 * Its filesystem's watch service is the real `VfsWasiFileSystem.watches`, wrapped only to count
 * service calls and to inject a busy transport; `revoke()` revokes the real lane.
 */
export function guestWatches(hooks: GuestWatchHooks = {}) {
  const fs = new TestVfs();
  fs.mkdirp("/dir/sub");
  const real = fs.watches;
  const settle = () => settleWatches(real);
  const write = (path: string, byte = 1) => {
    fs.writeFile(path, new Uint8Array([byte]));
    settle();
  };
  write("/dir/a");
  write("/dir/sub/b");
  const calls = { open: 0, read: 0, drain: 0, close: 0 };
  const state = { busy: false };
  const busy = () => {
    if (state.busy) throw new FilesystemError(EAGAIN, "filesystem transport busy");
  };
  const source: WatchFileSystem = {
    cells: real.cells,
    get revoked() {
      return real.revoked;
    },
    open: (handle, recursive, group) => {
      busy();
      calls.open++;
      const id = real.open(handle, recursive, group);
      hooks.afterOpen?.();
      return id;
    },
    read: (id) => {
      busy();
      calls.read++;
      const batch = real.read(id);
      hooks.duringRead?.();
      return batch;
    },
    drain: (group) => {
      busy();
      calls.drain++;
      const drained = real.drain!(group);
      hooks.duringRead?.();
      return drained;
    },
    close: (id) => {
      busy();
      calls.close++;
      real.close(id);
    },
  };
  Object.defineProperty(fs, "watches", { value: source, configurable: true });
  const module = watchGuestModule();
  /** One WASI instance over `fs`; several share its session as two programs over one client do. */
  const process = () => {
    const wasi = new Wasi({
      args: [],
      env: {},
      fs,
      preopens: { "/": "/" },
      stdout() {},
      stderr() {},
      sleep() {},
    });
    const instance = new WebAssembly.Instance(module, wasi.imports(module));
    wasi.start(instance);
    const descriptor = (path: string) => {
      const handle = fs.lookupHandle(path, true);
      if (handle === undefined) throw new Error(`missing fixture node ${path}`);
      fs.retain(handle);
      const resource: Resource =
        fs.stat(handle).kind === "directory"
          ? { kind: "directory", handle }
          : { kind: "file", handle, offset: 0, append: false };
      return wasi.descriptors.open(resource, RIGHTS_ALL, RIGHTS_ALL);
    };
    return { wasi, guest: watchGuest(instance), descriptor };
  };
  const { wasi, guest, descriptor } = process();
  const revoke = () => {
    const sab = real.cells.buffer;
    if (!(sab instanceof SharedArrayBuffer)) throw new Error("watch cells are not shared");
    wakeVfsLaneLost({ sab });
  };
  return {
    fs,
    real,
    calls,
    state,
    wasi,
    guest,
    write,
    settle,
    descriptor,
    revoke,
    process,
  };
}

export type GuestWatches = ReturnType<typeof guestWatches>;

/** A recursive watch over 50 new files with ~800-byte names: about 85 KB of records, more than one reply. */
export function longQueue(h: GuestWatches) {
  const deep = ["w", "x", "y", "z"].map((letter) => letter.repeat(200)).join("/");
  h.fs.mkdirp(`/dir/${deep}`);
  const id = h.guest.open(h.descriptor("/dir"), RECURSIVE).id;
  const files = Array.from({ length: 50 }, (_, index) => `${deep}/f${index}`);
  for (const file of files) h.write(`/dir/${file}`, 5);
  // A new file reports its name appearing, then its content changing.
  const expected = files.flatMap((name) => [
    { type: RENAME, name },
    { type: CHANGE, name },
  ]);
  return { id, expected };
}

/** Readiness neither calls the service nor writes guest memory or the commit counter. */
export function expectReady(h: GuestWatches, value: number): void {
  const calls = { ...h.calls };
  const generation = Atomics.load(h.real.cells, 3);
  const memory = new Uint8Array(h.guest.memory.buffer).slice();
  for (let query = 0; query < 3; query++) expect(h.guest.ready()).toBe(value);
  expect(h.calls).toEqual(calls);
  expect(Atomics.load(h.real.cells, 3)).toBe(generation);
  expect(new Uint8Array(h.guest.memory.buffer)).toEqual(memory);
}
