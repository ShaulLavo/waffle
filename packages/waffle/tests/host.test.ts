import { afterEach, expect, test } from "bun:test";
import { Wasi } from "../core/index";
import { EEXIST, EINVAL, ENOENT, ENOSYS, ENOTDIR, SUCCESS } from "../core/control/errno.js";
import {
  FilesystemError,
  TtyDeviceKind,
  type FileSystem,
  type ResolvedPath,
} from "../core/filesystem.js";
import { NodeKinds } from "../core/node-kinds.js";
import type { Resource, Stream } from "../core/descriptors.js";
import type { WasiOptions } from "../core/wasi.js";
import assert from "node:assert/strict";
import { TestVfs } from "./vfs-test-fs.js";
import { withoutResizableBuffer } from "./fixtures/memory-conversion.js";

const filesystems: TestVfs[] = [];
class MemFS extends TestVfs {
  constructor() {
    super();
    filesystems.push(this);
  }
}
afterEach(() => {
  for (const fs of filesystems.splice(0)) fs.close();
});
const ALL = (1n << 29n) - 1n;
function host(fs: FileSystem = new MemFS(), options: Partial<WasiOptions> = {}, fallback = false) {
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: { "/": "/" },
    stdout() {},
    stderr() {},
    sleep() {},
    ...options,
  });
  const memory = new WebAssembly.Memory({ initial: 1 });
  if (fallback) withoutResizableBuffer(memory);
  wasi.start({ exports: { memory, _start() {} } });
  const view = new DataView(memory.buffer);
  const bytes = new Uint8Array(memory.buffer);
  const calls = wasi["functions"]();
  function open(path: string, flags = 0) {
    const data = new TextEncoder().encode(path);
    bytes.set(data, 256);
    expect(calls.path_open(3, 0, 256, data.length, flags, ALL, ALL, 0, 1024)).toBe(0);
    return view.getUint32(1024, true);
  }
  return { wasi, memory, view, bytes, calls, open };
}
test("WASI preopens fill the lowest unreserved descriptor gaps", () => {
  for (const [reserved, expected] of [
    [[], [3, 4]],
    [[3], [4, 5]],
    [
      [3, 4, 5, 6, 7, 8, 9],
      [10, 11],
    ],
    [[5], [3, 4]],
    [
      [3, 10, 11, 12],
      [4, 5],
    ],
    [
      [3, 1_000_000],
      [4, 5],
    ],
  ] satisfies [number[], number[]][]) {
    const wasi = new Wasi({
      args: [],
      env: {},
      fs: new MemFS(),
      preopens: { "/": "/", "/tmp": "/tmp" },
      reservedFds: reserved,
      stdout() {},
      stderr() {},
      sleep() {},
    });
    expect(expected.map((fd) => wasi.descriptors.get(fd)?.preopen)).toEqual(["/", "/tmp"]);
    wasi.descriptors.dispose();
  }
});

test("WASI validates all reserved targets before opening stdio or filesystem preopens", () => {
  let preopens = 0;
  const fs = new MemFS();
  const preopen = fs.preopen.bind(fs);
  fs.preopen = (path) => {
    preopens++;
    return preopen(path);
  };
  expect(
    () =>
      new Wasi({
        args: [],
        env: {},
        fs,
        preopens: { "/": "/" },
        reservedFds: [3, 3],
        stdout() {},
        stderr() {},
        sleep() {},
      }),
  ).toThrow(RangeError);
  expect(preopens).toBe(0);
});

test("WASI reports inherited descriptors as non-preopens", () => {
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: new MemFS(),
    preopens: { "/": "/" },
    reservedFds: [3],
    stdout() {},
    stderr() {},
    sleep() {},
  });
  const calls = wasi["functions"]();
  const memory = new WebAssembly.Memory({ initial: 1 });
  wasi.start({ exports: { memory, _start() {} } });
  expect(calls.fd_prestat_get(0, 0)).toBe(8);
  expect(calls.fd_prestat_get(3, 0)).toBe(8);
  expect(wasi.descriptors.get(4)?.preopen).toBe("/");
  wasi.descriptors.dispose();
});

test("WASI duplicates really share the seek cursor, append flags, and lifetime", () => {
  const fs = new MemFS();
  fs.writeFile("/file", "hello");
  const h = host(fs);
  const fd = h.open("file");
  const dup = h.wasi.descriptors.dup(fd);
  expect(h.calls.fd_seek(dup, 2n, 0, 1024)).toBe(0);
  expect(h.calls.fd_tell(fd, 1024)).toBe(0);
  expect(h.view.getBigUint64(1024, true)).toBe(2n);
  expect(h.calls.fd_fdstat_set_flags(fd, 1)).toBe(0);
  h.bytes.set(new TextEncoder().encode("!"), 512);
  h.view.setUint32(0, 512, true);
  h.view.setUint32(4, 1, true);
  expect(h.calls.fd_write(dup, 0, 1, 1024)).toBe(0);
  expect(fs.seek(fileResource(h.wasi, fd).handle, 0n, "current")).toBe(6n);
  expect(new TextDecoder().decode(fs.readFile("/file"))).toBe("hello!");
  expect(h.calls.fd_close(fd)).toBe(0);
  expect(h.calls.fd_tell(dup, 1024)).toBe(0);
  expect(h.view.getBigUint64(1024, true)).toBe(6n);
});
test("core uses only the filesystem contract and accepts a zero-valued opaque handle", () => {
  const record = {
    kind: "file",
    ino: 89,
    nlink: 1,
    size: 4,
    atime: 0n,
    mtime: 0n,
    ctime: 0n,
  } as const;
  const unexpected = (): never => {
    throw new Error("unexpected filesystem call");
  };
  const fs: FileSystem = {
    write: unexpected,
    append: unexpected,
    seek: unexpected,
    resize: unexpected,
    setTimes: unexpected,
    readdir: unexpected,
    readdirPage: unexpected,
    create: unexpected,
    bindSocket: unexpected,
    unbindSocket: unexpected,
    connectSocket: unexpected,
    link: unexpected,
    realpath: unexpected,
    probe: unexpected,
    symlink: unexpected,
    readlink: unexpected,
    removePath: unexpected,
    rename: unexpected,
    preopen: () => 99,
    retain: (handle) => handle,
    release() {},
    resolve: () => ({
      parent: 99,
      name: "file",
      node: 0,
      trailingSlash: false,
      terminalDot: false,
    }),
    stat: (handle: number) => {
      expect(handle).toBe(0);
      return record;
    },
    read: (_handle: number, chunks: readonly Uint8Array[]) => {
      chunks[0]!.set([1, 2, 3, 4]);
      return 4;
    },
  };
  const h = host(fs);
  const fd = h.open("file");
  h.view.setUint32(0, 512, true);
  h.view.setUint32(4, 4, true);
  expect(h.calls.fd_read(fd, 0, 1, 1024)).toBe(0);
  expect(Array.from(h.bytes.subarray(512, 516))).toEqual([1, 2, 3, 4]);
});
const TRAILING_SLASH_CONTRACT = "FileSystem.resolve() must return trailingSlash as true or false";
/** path_open as the guest import sees it: the import wrapper answers a FilesystemError's errno. */
function pathOpen(h: ReturnType<typeof host>, path: string, oflags: number): number {
  const name = new TextEncoder().encode(path);
  h.bytes.set(name, 256);
  try {
    return h.calls.path_open(3, 0, 256, name.length, oflags, ALL, ALL, 0, 1024);
  } catch (error) {
    if (!(error instanceof FilesystemError) || error.message !== TRAILING_SLASH_CONTRACT)
      throw error;
    return error.errno;
  }
}
test("an embedder's trailingSlash marks a terminal device path only when it is a boolean", () => {
  const unexpected = (): never => {
    throw new Error("unexpected filesystem call");
  };
  const fs = (trailingSlash: unknown): FileSystem => ({
    write: unexpected,
    append: unexpected,
    seek: unexpected,
    resize: unexpected,
    setTimes: unexpected,
    readdir: unexpected,
    readdirPage: unexpected,
    create: unexpected,
    bindSocket: unexpected,
    unbindSocket: unexpected,
    connectSocket: unexpected,
    link: unexpected,
    realpath: unexpected,
    probe: unexpected,
    symlink: unexpected,
    readlink: unexpected,
    removePath: unexpected,
    rename: unexpected,
    read: unexpected,
    preopen: () => 99,
    retain: (handle) => handle,
    release() {},
    resolve: () => ({
      parent: 99,
      name: "tty",
      node: 0,
      trailingSlash: trailingSlash as boolean,
      terminalDot: false,
    }),
    stat: () => ({
      kind: NodeKinds.FILE,
      ino: 5,
      nlink: 1,
      size: 0,
      atime: 0n,
      mtime: 0n,
      ctime: 0n,
      ttyDevice: { kind: TtyDeviceKind.TTY },
    }),
  });
  // No terminal opener is installed, so a path the slash does not refuse reaches ENOSYS.
  for (const [trailingSlash, errno] of [
    [true, ENOTDIR],
    [false, ENOSYS],
    [1, EINVAL],
    ["true", EINVAL],
  ] as const) {
    expect(pathOpen(host(fs(trailingSlash)), "tty", 0)).toBe(errno);
  }
});
const O_CREAT = 1;
const O_EXCL = 4;
const MISSING_FIELD = Symbol("missing trailingSlash");
/** A filesystem whose resolve() reports `trailingSlash` as `reported` once fixtures are written. */
class TrailingSlashVfs extends MemFS {
  reported: unknown = undefined;
  replace = false;
  override resolve(
    directory: number,
    path: string,
    followFinal?: boolean,
    rooted?: boolean,
  ): ResolvedPath | number {
    const result = super.resolve(directory, path, followFinal, rooted);
    if (typeof result === "number" || !this.replace) return result;
    const { parent, name, node, terminalDot } = result;
    // The embedder's declared type cannot stop a wrong value at runtime; forge one here.
    if (this.reported === MISSING_FIELD) return { parent, name, node, terminalDot } as ResolvedPath;
    return { parent, name, node, terminalDot, trailingSlash: this.reported as boolean };
  }
}
const INVALID_TRAILING_SLASHES: readonly unknown[] = [1, "true", null, undefined, MISSING_FIELD];
function openAt(fs: TrailingSlashVfs, path: string, oflags: number): number {
  return pathOpen(host(fs), path, oflags);
}
/** `/file` exists; with `override`, resolve() then reports `override.reported` for every path. */
function trailingSlashFs(override?: { readonly reported: unknown }): TrailingSlashVfs {
  const fs = new TrailingSlashVfs();
  fs.writeFile("/file", "data");
  if (override === undefined) return fs;
  fs.reported = override.reported;
  fs.replace = true;
  return fs;
}
test("a boolean trailingSlash keeps the create, exclusive-create and refused-open answers", () => {
  expect(openAt(trailingSlashFs(), "file", O_CREAT | O_EXCL)).toBe(EEXIST);
  expect(openAt(trailingSlashFs(), "file/", O_CREAT | O_EXCL)).toBe(ENOTDIR);
  expect(openAt(trailingSlashFs(), "absent/", O_CREAT)).toBe(ENOENT);
  expect(openAt(trailingSlashFs(), "absent", 0)).toBe(ENOENT);
  const created = trailingSlashFs();
  expect(openAt(created, "new", O_CREAT)).toBe(SUCCESS);
  expect(created.readFile("/new")).toBeDefined();
  for (const reported of [true, false]) {
    expect(openAt(trailingSlashFs({ reported }), "file", O_CREAT | O_EXCL)).toBe(
      reported ? ENOTDIR : EEXIST,
    );
    expect(openAt(trailingSlashFs({ reported }), "absent", O_CREAT)).toBe(
      reported ? ENOENT : SUCCESS,
    );
  }
});
test("an embedder trailingSlash other than true or false is refused with EINVAL", () => {
  for (const reported of INVALID_TRAILING_SLASHES) {
    expect(openAt(trailingSlashFs({ reported }), "file", O_CREAT | O_EXCL)).toBe(EINVAL);
    expect(openAt(trailingSlashFs({ reported }), "absent", 0)).toBe(EINVAL);
    const fs = trailingSlashFs({ reported });
    expect(openAt(fs, "new", O_CREAT)).toBe(EINVAL);
    fs.replace = false;
    expect(openAt(fs, "new", 0)).toBe(ENOENT);
  }
});
test("injected stdio are descriptors with real stream readiness and errno results", () => {
  const state = { readable: false, writable: false, hangup: false };
  const stdin: Stream = { kind: "pipe", read: () => -6, write: () => -64, readiness: () => state };
  const h = host(new MemFS(), { stdio: { 0: stdin } });
  expect(h.wasi.descriptors.get(0)!.resource).toBe(stdin);
  h.view.setUint32(0, 512, true);
  h.view.setUint32(4, 1, true);
  expect(h.calls.fd_read(0, 0, 1, 1024)).toBe(6);
  expect(h.calls.fd_write(0, 0, 1, 1024)).toBe(64);
});

test("a duplicate holds its own kernel slot on the open description it shares", () => {
  const fs = new MemFS();
  fs.writeFile("/file", "data");
  // Stdio endpoint slot handles are released too; track only the handles this test retains.
  const retained = new Set<unknown>();
  const released = new Set<unknown>();
  const retain = fs.retain.bind(fs);
  const release = fs.release.bind(fs);
  // The kernel slot is real, so the tracking wrappers keep the handle's real lifetime.
  fs.retain = (handle) => {
    retained.add(handle);
    return retain(handle);
  };
  fs.release = (handle) => {
    if (retained.has(handle)) released.add(handle);
    release(handle);
  };
  const h = host(fs);
  const fd = h.open("file");
  const file = h.wasi.descriptors.get(fd)?.resource;
  const dup = h.wasi.descriptors.dup(fd);
  // The kernel duplicates the slot itself: no second filesystem handle is retained.
  expect(retained.size).toBe(2); // preopen + the opened file
  expect(h.wasi.descriptors.get(dup)?.description).toBe(h.wasi.descriptors.get(fd)?.description);
  expect(h.calls.fd_close(fd)).toBe(0);
  expect(file?.kind === "file" && released.has(file.handle)).toBe(true); // fd's own slot.
  // The duplicate's slot keeps the open description, and its offset, alive.
  h.view.setUint32(0, 512, true);
  h.view.setUint32(4, 4, true);
  expect(h.calls.fd_read(dup, 0, 1, 1024)).toBe(0);
  expect(new TextDecoder().decode(h.bytes.slice(512, 516))).toBe("data");
  expect(h.calls.fd_close(dup)).toBe(0);
  h.wasi.descriptors.dispose();
  expect(released).toEqual(retained);
});

test("opaque handles distinguish separate nodes with the same serialized inode", () => {
  const fs = new MemFS();
  fs.writeFile("/first", "first");
  fs.writeFile("/second", "other");
  // Worker snapshots can contain independently allocated nodes with colliding inode metadata.
  const secondNode: { ino: number } = fs.lookup("/second")!;
  secondNode.ino = fs.lookup("/first")!.ino;
  const h = host(fs);
  const first = h.open("first");
  const second = h.open("second");
  h.view.setUint32(0, 512, true);
  h.view.setUint32(4, 5, true);
  expect(h.calls.fd_read(first, 0, 1, 1024)).toBe(0);
  expect(new TextDecoder().decode(h.bytes.subarray(512, 517))).toBe("first");
  expect(fileResource(h.wasi, first).handle).not.toBe(fileResource(h.wasi, second).handle);
  expect(h.calls.fd_close(second)).toBe(0);
  h.wasi.descriptors.dispose();
});

for (const operation of ["read", "write"] as const) {
  test(`positioned ${operation} reacquires fallback memory after filesystem reentry`, () => {
    const fs = new MemFS();
    fs.writeFile("/file", "abc");
    const h = host(fs, {}, true);
    const fd = h.open("file");
    h.bytes.set(new TextEncoder().encode("xyz"), 512);
    h.view.setUint32(0, 512, true);
    h.view.setUint32(4, 3, true);
    const original = fs[operation].bind(fs);
    fs[operation] = (...args) => {
      const result = original(...args);
      h.memory.grow(1);
      return result;
    };
    expect(h.calls[operation === "read" ? "fd_pread" : "fd_pwrite"](fd, 0, 1, 0n, 1024)).toBe(0);
    expect(new DataView(h.memory.buffer).getUint32(1024, true)).toBe(3);
    if (operation === "read")
      expect(new TextDecoder().decode(new Uint8Array(h.memory.buffer, 512, 3))).toBe("abc");
    else expect(new TextDecoder().decode(fs.readFile("/file"))).toBe("xyz");
    h.wasi.descriptors.dispose();
  });
}

for (const operation of ["read", "write"] as const)
  for (const positioned of [false, true]) {
    test(`filesystem ${operation} errno preserves cursor and output count (positioned=${positioned})`, () => {
      const fs = new MemFS();
      fs.writeFile("/file", "abc");
      const h = host(fs);
      const fd = h.open("file");
      fs.seek(fileResource(h.wasi, fd).handle, 2n, "set");
      fs[operation] = () => -51;
      h.view.setUint32(0, 512, true);
      h.view.setUint32(4, 3, true);
      h.view.setUint32(1024, 1234, true);
      expect(
        positioned
          ? h.calls[operation === "read" ? "fd_pread" : "fd_pwrite"](fd, 0, 1, 0n, 1024)
          : h.calls[operation === "read" ? "fd_read" : "fd_write"](fd, 0, 1, 1024),
      ).toBe(51);
      expect(fs.seek(fileResource(h.wasi, fd).handle, 0n, "current")).toBe(2n);
      expect(h.view.getUint32(1024, true)).toBe(1234);
      h.wasi.descriptors.dispose();
    });
  }

test("filesystem resize errors propagate through allocation, resize and path truncation", () => {
  const fs = new MemFS();
  fs.writeFile("/file", "abc");
  const h = host(fs);
  const fd = h.open("file");
  fs.resize = () => 51;
  expect(h.calls.fd_allocate(fd, 0n, 10n)).toBe(51);
  expect(h.calls.fd_filestat_set_size(fd, 10n)).toBe(51);
  expect(h.calls.path_open(3, 0, 256, 4, 8, ALL, ALL, 0, 1024)).toBe(51);
  expect(h.wasi.descriptors.get(fd + 1)).toBeUndefined();
  expect(new TextDecoder().decode(fs.readFile("/file"))).toBe("abc");
  h.wasi.descriptors.dispose();
});

test("filesystem timestamp errors propagate for descriptor and path operations", () => {
  const fs = new MemFS();
  fs.writeFile("/file", "abc");
  const h = host(fs);
  const fd = h.open("file");
  fs.setTimes = () => 69;
  expect(h.calls.fd_filestat_set_times(fd, 0n, 1n, 4)).toBe(69);
  expect(h.calls.path_filestat_set_times(3, 0, 256, 4, 0n, 1n, 4)).toBe(69);
  h.wasi.descriptors.dispose();
});

test("append writes reacquire guest view after memory growth during append", () => {
  const fs = new MemFS();
  fs.writeFile("/file", "abc");
  const h = host(fs, {}, true);
  const fd = h.open("file");
  expect(h.calls.fd_fdstat_set_flags(fd, 1)).toBe(0);
  h.bytes[512] = 33;
  h.view.setUint32(0, 512, true);
  h.view.setUint32(4, 1, true);
  const append = fs.append.bind(fs);
  fs.append = (handle, chunks) => {
    const result = append(handle, chunks);
    h.memory.grow(1);
    return result;
  };
  expect(h.calls.fd_write(fd, 0, 1, 1024)).toBe(0);
  expect(new DataView(h.memory.buffer).getUint32(1024, true)).toBe(1);
  expect(new TextDecoder().decode(fs.readFile("/file"))).toBe("abc!");
  expect(fs.seek(fileResource(h.wasi, fd).handle, 0n, "current")).toBe(4n);
  h.wasi.descriptors.dispose();
});
test("fd_sync and fd_datasync invoke the filesystem durability barrier and report failure", () => {
  const fs = new MemFS();
  fs.writeFile("/file", "saved");
  const calls: number[] = [];
  const withSync: FileSystem = Object.assign(fs, {
    sync(handle: number) {
      calls.push(handle);
      return 29;
    },
  });
  const h = host(withSync);
  const fd = h.open("file");
  expect(h.calls.fd_sync(fd)).toBe(29);
  expect(h.calls.fd_datasync(fd)).toBe(29);
  expect(calls.length).toBe(2);
  expect(h.calls.fd_sync(999)).toBe(8);
});

test("WASI rejects unsupported synchronous I/O flags before changing files or descriptors", () => {
  const fs = new MemFS();
  fs.writeFile("/file", "saved");
  const h = host(fs);
  const fd = h.open("file");
  const result = 1024;
  const path = 256;
  const savedResult = 0xffffffff;
  const descriptors = h.wasi.descriptors.inheritable();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  try {
    expect(h.calls.fd_fdstat_set_flags(fd, 1)).toBe(0);
    for (const sync of [2, 8, 16]) {
      h.view.setUint32(result, savedResult, true);
      expect(h.calls.fd_fdstat_set_flags(fd, sync)).toBe(58);
      expect(fileResource(h.wasi, fd).append).toBe(true);
      expect(h.wasi.fdReopen(fd, 8, sync, ALL, result)).toBe(58);

      h.bytes.set(encoder.encode("file"), path);
      expect(h.calls.path_open(3, 0, path, 4, 8, ALL, ALL, sync, result)).toBe(58);
      expect(decoder.decode(fs.readFile("/file"))).toBe("saved");

      h.bytes.set(encoder.encode("missing"), path);
      expect(h.calls.path_open(3, 0, path, 7, 1, ALL, ALL, sync, result)).toBe(58);
      expect(fs.readFile("/missing")).toBeUndefined();
      expect(h.view.getUint32(result, true)).toBe(savedResult);
      expect(h.wasi.descriptors.inheritable()).toEqual(descriptors);
    }
  } finally {
    h.wasi.descriptors.dispose();
  }
});

function fileResource(wasi: Wasi, fd: number): Extract<Resource, { kind: "file" }> {
  const resource = wasi.descriptors.get(fd)?.resource;
  assert.ok(resource?.kind === "file");
  return resource;
}
