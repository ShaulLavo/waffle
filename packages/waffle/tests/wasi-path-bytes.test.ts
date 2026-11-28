import { expect, test } from "bun:test";
import type { FileSystem } from "../core/filesystem.js";
import {
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_FILESTAT_SET_MODE,
  RIGHT_FD_READ,
} from "../core/rights.js";
import { Wasi } from "../core/wasi.js";
import { FilesystemClient } from "../fs/client.js";
import { MemFS } from "../fs/memory.js";
import { createFilesystemConnection } from "../fs/protocol.js";
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js";

const ROOT = 3;
const PATH = 128;
const OTHER = 512;
const USED = 1024;
const OUTPUT = 2048;
const CAPACITY = 4096;
const RAW_80 = [0x80];
const RAW_81 = [0x81];
const REPLACEMENT = [0xef, 0xbf, 0xbd];

const preview1 = guestModule("wasi_snapshot_preview1", [
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
  { name: "fd_close", parameters: ["i32"] },
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
  { name: "fd_prestat_get", parameters: ["i32", "i32"] },
  { name: "fd_prestat_dir_name", parameters: ["i32", "i32", "i32"] },
  { name: "fd_readdir", parameters: ["i32", "i32", "i32", "i64", "i32"] },
  { name: "path_create_directory", parameters: ["i32", "i32", "i32"] },
  { name: "path_filestat_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  {
    name: "path_filestat_set_times",
    parameters: ["i32", "i32", "i32", "i32", "i64", "i64", "i32"],
  },
  { name: "path_link", parameters: ["i32", "i32", "i32", "i32", "i32", "i32", "i32"] },
  { name: "path_readlink", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
  { name: "path_remove_directory", parameters: ["i32", "i32", "i32"] },
  { name: "path_rename", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
  { name: "path_symlink", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "path_unlink_file", parameters: ["i32", "i32", "i32"] },
]);
const runtimeFs = guestModule("runtime_fs", [
  {
    name: "path_open_cooperative",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i64", "i32"],
  },
  { name: "path_permissions_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "path_filestat_set_mode", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "fd_filestat_set_mode", parameters: ["i32", "i32"] },
  { name: "path_realpath", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
  { name: "path_probe", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "watch_open", parameters: ["i32", "i32", "i32"] },
  { name: "watch_read", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "watch_close", parameters: ["i32"] },
]);

function guest(fs: FileSystem, preopens: Record<string, string> = { "/": "/" }) {
  const memory = new WebAssembly.Memory({ initial: 4 });
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens,
    namespaces: { env: { memory } },
    stdout() {},
    stderr() {},
    sleep() {},
  });
  const standard = new WebAssembly.Instance(preview1, wasi.imports(preview1));
  const extension = new WebAssembly.Instance(runtimeFs, wasi.imports(runtimeFs));
  wasi.start(standard);
  const bytes = new Uint8Array(memory.buffer);
  const view = new DataView(memory.buffer);
  const call = (name: string, ...args: (number | bigint)[]) =>
    guestFunction(standard, name)(...args);
  const extra = (name: string, ...args: (number | bigint)[]) =>
    guestFunction(extension, name)(...args);
  const put = (name: readonly number[], at = PATH) => {
    bytes.set(name, at);
    return name.length;
  };
  const word = (at = USED) => view.getUint32(at, true);
  const output = (length = word(), at = OUTPUT) => Array.from(bytes.subarray(at, at + length));
  const open = (at: number, length: number, flags = 0) => {
    expect(call("path_open", ROOT, 1, at, length, flags, RIGHT_FD_FILESTAT_GET, 0n, 0, USED)).toBe(
      0,
    );
    return word();
  };
  const close = (fd: number) => expect(call("fd_close", fd)).toBe(0);
  const stat = (name: readonly number[], follow = 0) =>
    call("path_filestat_get", ROOT, follow, PATH, put(name), OUTPUT);
  const mode = (name: readonly number[]) => {
    expect(extra("path_permissions_get", ROOT, PATH, put(name), 0, OUTPUT)).toBe(0);
    return word(OUTPUT);
  };
  return { wasi, bytes, view, call, extra, put, word, output, open, close, stat, mode };
}

async function withGuest(run: (value: ReturnType<typeof guest>) => void): Promise<void> {
  const pair = createFilesystemConnection();
  const fs = new FilesystemClient(pair.client);
  const worker = new Worker(new URL("./fixtures/filesystem-port-service.ts", import.meta.url).href);
  const stopped = new Promise<void>((resolve) =>
    worker.addEventListener("close", () => resolve(), { once: true }),
  );
  try {
    worker.postMessage({ connect: pair.server }, [pair.server.port]);
    await fs.asyncCall("preopen", ["/"]);
    const value = guest(fs);
    try {
      run(value);
    } finally {
      value.wasi.dropWatches();
      value.wasi.descriptors.dispose();
    }
  } finally {
    fs.dispose();
    worker.terminate();
    await stopped;
    pair.server.port.close();
  }
}

test("Preview 1 reopens the exact names returned by readdir and runtime_fs watches", async () => {
  await withGuest((g) => {
    expect(g.extra("watch_open", ROOT, 1, USED)).toBe(0);
    const watch = g.word();
    const names = [RAW_80, RAW_81, REPLACEMENT];
    const inodes = names.map((name) => {
      const fd = g.open(PATH, g.put(name), 1 | 4);
      expect(g.call("fd_filestat_get", fd, OUTPUT)).toBe(0);
      const inode = g.view.getBigUint64(OUTPUT + 8, true);
      g.close(fd);
      return inode;
    });
    expect(new Set(inodes).size).toBe(names.length);

    expect(g.call("fd_readdir", ROOT, OUTPUT, CAPACITY, 0n, USED)).toBe(0);
    const seen: number[][] = [];
    const end = OUTPUT + g.word();
    for (let at = OUTPUT; at < end;) {
      const length = g.word(at + 16);
      const inode = g.view.getBigUint64(at + 8, true);
      const nameAt = at + 24;
      at = nameAt + length;
      if (g.bytes[nameAt] === 0x2e) continue;
      const name = g.output(length, nameAt);
      const fd = g.open(nameAt, length);
      expect(g.call("fd_filestat_get", fd, OTHER)).toBe(0);
      expect(g.view.getBigUint64(OTHER + 8, true)).toBe(inode);
      expect(inode).toBe(inodes[seen.length]!);
      g.close(fd);
      seen.push(name);
    }
    expect(seen).toEqual(names);

    expect(g.extra("watch_read", watch, OUTPUT, CAPACITY, USED)).toBe(0);
    const watched: number[][] = [];
    const watchEnd = OUTPUT + g.word();
    for (let at = OUTPUT; at < watchEnd;) {
      const type = g.word(at);
      expect([1, 2]).toContain(type);
      const length = g.word(at + 4);
      const nameAt = at + 8;
      at += 8 + ((length + 3) & ~3);
      if (type !== 2) continue;
      const fd = g.open(nameAt, length);
      expect(g.call("fd_filestat_get", fd, OTHER)).toBe(0);
      expect(g.view.getBigUint64(OTHER + 8, true)).toBe(inodes[watched.length]!);
      g.close(fd);
      watched.push(g.output(length, nameAt));
    }
    expect(watched).toEqual(names);
    expect(g.extra("watch_close", watch)).toBe(0);
  });
});

test("runtime_fs resolves and mutates raw-byte paths independently", async () => {
  await withGuest((g) => {
    for (const name of [RAW_80, RAW_81, REPLACEMENT]) g.close(g.open(PATH, g.put(name), 1 | 4));
    const candidates = [0x82, 0, 0x81, 0, 0xef, 0xbf, 0xbd, 0];
    expect(g.extra("path_probe", ROOT, PATH, g.put(candidates), 1, USED)).toBe(0);
    expect(g.word()).toBe(1);
    expect(g.extra("path_filestat_set_mode", ROOT, PATH, g.put(RAW_80), 0, 0o640)).toBe(0);
    expect(g.extra("path_filestat_set_mode", ROOT, PATH, g.put(REPLACEMENT), 0, 0o400)).toBe(0);
    expect(
      g.extra(
        "path_open_cooperative",
        ROOT,
        1,
        PATH,
        g.put(RAW_81),
        0,
        RIGHT_FD_READ | RIGHT_FD_FILESTAT_SET_MODE,
        0n,
        0,
        -1n,
        USED,
      ),
    ).toBe(0);
    expect(g.word()).toBe(0);
    const fd = g.word(USED + 4);
    expect(g.extra("fd_filestat_set_mode", fd, 0o200)).toBe(0);
    g.close(fd);
    expect([RAW_80, RAW_81, REPLACEMENT].map(g.mode)).toEqual([0o640, 0o200, 0o400]);

    g.bytes[OUTPUT] = 0xcc;
    expect(g.extra("path_realpath", ROOT, PATH, g.put(RAW_81), OUTPUT, 1, USED)).toBe(42);
    expect(g.word()).toBe(2);
    expect(g.bytes[OUTPUT]).toBe(0xcc);
    expect(g.extra("path_realpath", ROOT, PATH, g.put(RAW_81), OUTPUT, 2, USED)).toBe(0);
    expect(g.output()).toEqual([0x2f, 0x81]);
  });
});

test("Preview 1 reports the byte length and exact bytes of a preopen name", () => {
  const fs = new MemFS();
  const g = guest(fs, { "/": "/", "/\udc80\ufffd": "/" });
  try {
    expect(g.call("fd_prestat_get", 4, OUTPUT)).toBe(0);
    expect(g.word(OUTPUT + 4)).toBe(5);
    expect(g.call("fd_prestat_dir_name", 4, OUTPUT, 5)).toBe(0);
    expect(g.output(5)).toEqual([0x2f, 0x80, 0xef, 0xbf, 0xbd]);
    expect(g.call("fd_prestat_dir_name", 4, g.bytes.length - 4, 5)).toBe(21);
  } finally {
    g.wasi.descriptors.dispose();
  }
  expect(() => guest(fs, { "/": "/", "/\udcc3\udca9": "/" })).toThrow(
    expect.objectContaining({ errno: 28 }),
  );
});

test("Preview 1 preserves raw bytes across symlink targets, hard links and rename", async () => {
  await withGuest((g) => {
    g.close(g.open(PATH, g.put(RAW_80), 1 | 4));
    expect(g.stat(RAW_80)).toBe(0);
    const inode = g.view.getBigUint64(OUTPUT + 8, true);
    expect(g.call("path_symlink", PATH, g.put(RAW_80), ROOT, OTHER, g.put(RAW_81, OTHER))).toBe(0);
    expect(g.call("path_readlink", ROOT, PATH, g.put(RAW_81), OUTPUT, 1, USED)).toBe(0);
    expect(g.output()).toEqual(RAW_80);
    expect(g.stat(RAW_81)).toBe(0);
    expect(g.view.getBigUint64(OUTPUT + 32, true)).toBe(1n);
    expect(g.stat(RAW_81, 1)).toBe(0);
    expect(g.view.getBigUint64(OUTPUT + 8, true)).toBe(inode);
    expect(
      g.call("path_link", ROOT, 1, PATH, g.put(RAW_81), ROOT, OTHER, g.put(REPLACEMENT, OTHER)),
    ).toBe(0);
    const moved = [0x82];
    expect(
      g.call("path_rename", ROOT, PATH, g.put(REPLACEMENT), ROOT, OTHER, g.put(moved, OTHER)),
    ).toBe(0);
    expect(g.stat(REPLACEMENT)).toBe(44);
    expect(g.call("path_filestat_set_times", ROOT, 0, PATH, g.put(moved), 0n, 123n, 4)).toBe(0);
    expect(g.stat(moved)).toBe(0);
    expect(g.view.getBigUint64(OUTPUT + 8, true)).toBe(inode);
    expect(g.view.getBigUint64(OUTPUT + 48, true)).toBe(123n);
    expect(g.call("path_unlink_file", ROOT, PATH, g.put(RAW_80))).toBe(0);
    expect(g.stat(RAW_81, 1)).toBe(44);
    expect(g.stat(moved)).toBe(0);
    expect(g.call("path_create_directory", ROOT, PATH, g.put(RAW_80))).toBe(0);
    expect(g.call("path_remove_directory", ROOT, PATH, g.put(RAW_80))).toBe(0);
    expect(g.stat(RAW_80)).toBe(44);
  });
});
