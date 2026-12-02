import { afterEach, describe, expect, test } from "bun:test";
import { sameInode } from "../core/fd-reopen.js";
import type { FileHandle, FileStat, FileSystem } from "../core/filesystem.js";
import { encodePathBytes } from "../core/path-bytes.js";
import { RIGHT_FD_WRITE } from "../core/rights.js";
import { Errno } from "../vfs/errno.js";
import { VfsOpcode } from "../vfs/transport/lane-layout.js";
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js";
import { link } from "./fixtures/runtime-fs-guest.js";
import { TestVfs } from "./vfs-test-fs.js";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
});

function testVfs(): TestVfs {
  const fs = new TestVfs();
  cleanup.push(() => fs.close());
  return fs;
}

/** The kernel FD behind an open adapter handle (white-box: proves the number was reused). */
function kernelFd(fs: TestVfs, handle: FileHandle): number {
  const handles = (fs as unknown as { handles: Map<FileHandle, { kind: string; fd?: number }> })
    .handles;
  const rec = handles.get(handle);
  if (rec?.kind !== "open" || rec.fd === undefined) throw new Error("handle is not open");
  return rec.fd;
}

function openDirectory(fs: TestVfs, root: FileHandle, path: string): FileHandle {
  const resolved = fs.resolve(root, path);
  if (typeof resolved === "number" || resolved.node === undefined) throw new Error(path);
  fs.retain(resolved.node);
  return resolved.node;
}

function exists(fs: TestVfs, dir: FileHandle, name: string): boolean {
  const resolved = fs.resolve(dir, name, false);
  if (typeof resolved === "number") throw new Error(`resolve ${name}: ${resolved}`);
  return resolved.node !== undefined;
}

function linkTarget(fs: TestVfs, dir: FileHandle, name: string): string {
  const resolved = fs.resolve(dir, name, false);
  if (typeof resolved === "number" || resolved.node === undefined) throw new Error(name);
  return fs.readlink(resolved.node);
}

describe("descriptor-scoped caches", () => {
  test("a reused directory FD never answers from the closed directory's lookups", () => {
    const fs = testVfs();
    fs.mkdirp("/a");
    fs.mkdirp("/b");
    fs.writeFile("/a/only-a", "A");
    fs.writeFile("/b/only-b", "B");
    link(fs, "/a/link", "only-a");
    link(fs, "/b/link", "only-b");
    const root = fs.preopen("/");

    const a = openDirectory(fs, root, "a");
    const fd = kernelFd(fs, a);
    expect(exists(fs, a, "only-a")).toBe(true);
    expect(exists(fs, a, "only-b")).toBe(false);
    expect(fs.probe(a, ["only-a"], "file")).toBe(0);
    expect(fs.probe(a, ["only-b"], "file")).toBe(-1);
    expect(fs.realpath(a, "link", true)).toBe("/a/only-a");
    expect(linkTarget(fs, a, "link")).toBe("only-a");
    fs.release(a);

    const b = openDirectory(fs, root, "b");
    expect(kernelFd(fs, b)).toBe(fd);
    expect(exists(fs, b, "only-a")).toBe(false);
    expect(exists(fs, b, "only-b")).toBe(true);
    expect(fs.probe(b, ["only-a"], "file")).toBe(-1);
    expect(fs.probe(b, ["only-b"], "file")).toBe(0);
    expect(fs.realpath(b, "link", true)).toBe("/b/only-b");
    expect(linkTarget(fs, b, "link")).toBe("only-b");
    fs.release(b);
  });

  test("closing a directory drops the cache entries it scoped", () => {
    const fs = testVfs();
    fs.mkdirp("/c");
    fs.writeFile("/c/f", "x");
    const root = fs.preopen("/");
    const statCache = (fs as unknown as { statCache: { size: number } }).statCache;
    const before = statCache.size;
    const c = openDirectory(fs, root, "c");
    exists(fs, c, "f");
    exists(fs, c, "missing");
    expect(statCache.size).toBeGreaterThan(before);
    fs.release(c);
    expect(statCache.size).toBe(before);
  });
});

describe("open access", () => {
  test("a write-only file opens for writing through path_open", () => {
    const fs = testVfs();
    fs.mkdirp("/w");
    fs.writeFile("/w/secret", "old", 0o600);
    const node = fs.lookup("/w/secret");
    if (!node) throw new Error("missing /w/secret");
    node.mode = 0o200;

    const host = createPathOpenHost(fs);
    cleanup.push(() => host.wasi.descriptors.dispose());
    const opened = host.openRaw(3, "w/secret", { base: RIGHT_FD_WRITE, inheriting: 0n });
    expect(opened.errno).toBe(0);
    const resource = host.wasi.descriptors.get(opened.fd)?.resource;
    if (resource?.kind !== "file") throw new Error("expected a file descriptor");
    expect(fs.write(resource.handle, [encoder.encode("new")], 0)).toBe(3);
    expect(host.close(opened.fd)).toBe(0);

    node.mode = 0o600;
    expect(decoder.decode(fs.readFile("/w/secret"))).toBe("new");
  });
});

interface Dirent {
  readonly cookie: bigint;
  readonly ino: bigint;
  readonly name: string;
}

/** Complete records in one `fd_readdir` buffer; a cut-off last record is left for the next call. */
function parseDirents(bytes: Uint8Array): Dirent[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Dirent[] = [];
  let off = 0;
  while (off + 24 <= bytes.byteLength) {
    const nameLen = view.getUint32(off + 16, true);
    if (off + 24 + nameLen > bytes.byteLength) break;
    out.push({
      cookie: view.getBigUint64(off, true),
      ino: view.getBigUint64(off + 8, true),
      name: decoder.decode(bytes.subarray(off + 24, off + 24 + nameLen)),
    });
    off += 24 + nameLen;
  }
  return out;
}

/** Read from `cookie` to the end with `bufLen`-byte buffers, as wasi-libc's readdir does. */
function readAllDirents(fs: TestVfs, dir: FileHandle, bufLen: number, cookie = 0n): Dirent[] {
  let out: Dirent[] = [];
  for (let calls = 0; calls < 1000; calls++) {
    const bytes = fs.readdirPage(dir, cookie, bufLen);
    const page = parseDirents(bytes);
    out = out.concat(page);
    if (bytes.byteLength < bufLen) return out;
    if (page.length === 0) throw new Error("buffer too small for one record");
    cookie = page[page.length - 1]!.cookie;
  }
  throw new Error("readdir never finished");
}

describe("fd_readdir", () => {
  test("`..` carries the parent's inode, and the root is its own parent", () => {
    const fs = testVfs();
    fs.mkdirp("/p/child");
    const root = fs.preopen("/");
    const child = openDirectory(fs, root, "p/child");
    const parentIno = BigInt(fs.lookup("/p")!.ino);
    const childEntries = parseDirents(fs.readdirPage(child, 0n, 4096));
    expect(childEntries[0]).toMatchObject({ name: ".", ino: BigInt(fs.lookup("/p/child")!.ino) });
    expect(childEntries[1]).toMatchObject({ name: "..", ino: parentIno });
    const rootIno = BigInt(fs.stat(root).ino);
    const rootEntries = parseDirents(fs.readdirPage(root, 0n, 4096));
    expect(rootEntries[1]).toMatchObject({ name: "..", ino: rootIno });
    fs.release(child);
  });

  test("tiny buffers page through every entry once, fetching only what fits", () => {
    const fs = testVfs();
    const names = Array.from({ length: 40 }, (_, i) => `entry-${String(i).padStart(2, "0")}`);
    fs.mkdirp("/many");
    for (const name of names) fs.writeFile(`/many/${name}`, "");
    const root = fs.preopen("/");
    const dir = openDirectory(fs, root, "many");

    const limits: number[] = [];
    const client = fs.client as unknown as { invokeSync: (...args: unknown[]) => unknown };
    const invoke = client.invokeSync.bind(client);
    client.invokeSync = (...args: unknown[]) => {
      if (args[0] === VfsOpcode.READDIR_FD) limits.push(Number(args[3]));
      return invoke(...args);
    };
    const all = readAllDirents(fs, dir, 40);
    client.invokeSync = invoke;

    expect(all.map((e) => e.name)).toEqual([".", ".."].concat(names));
    expect(new Set(all.map((e) => e.cookie)).size).toBe(all.length);
    expect(limits.length).toBeGreaterThan(1);
    for (const limit of limits) expect(limit).toBeLessThanOrEqual(3);
    fs.release(dir);
  });

  test.each([
    ["deleting", (fs: TestVfs) => fs.remove("/scan/b")],
    ["adding", (fs: TestVfs) => fs.writeFile("/scan/a", "")],
  ])("cookies stay on their entry when %s an earlier entry mid-scan", (_label, mutate) => {
    const fs = testVfs();
    fs.mkdirp("/scan");
    for (const name of ["b", "c", "d", "e", "f"]) fs.writeFile(`/scan/${name}`, "");
    const root = fs.preopen("/");
    const dir = openDirectory(fs, root, "scan");

    const first = parseDirents(fs.readdirPage(dir, 0n, 25 + 26 + 25 + 25));
    expect(first.map((e) => e.name)).toEqual([".", "..", "b", "c"]);
    mutate(fs);
    const rest = readAllDirents(fs, dir, 4096, first[first.length - 1]!.cookie);
    expect(rest.map((e) => e.name)).toEqual(["d", "e", "f"]);
    fs.release(dir);
  });
});

describe("inode identity and trailing slashes", () => {
  function fakeFs(stats: Record<number, FileStat & { readonly dev?: number }>): FileSystem {
    return { stat: (handle: number) => stats[handle]! } as unknown as FileSystem;
  }

  test("sameInode compares the device as well as the mount-local inode number", () => {
    const base = { kind: "directory", nlink: 1, size: 0, atime: 0n, mtime: 0n, ctime: 0n } as const;
    const fs = fakeFs({
      1: { ...base, ino: 5, dev: 1 },
      2: { ...base, ino: 5, dev: 2 },
      3: { ...base, ino: 5, dev: 1 },
    });
    expect(sameInode(fs, 1, 2)).toBe(false);
    expect(sameInode(fs, 1, 3)).toBe(true);
  });

  test("adapter stats carry the device", () => {
    const fs = testVfs();
    fs.mkdirp("/d");
    const root = fs.preopen("/");
    const d = openDirectory(fs, root, "d");
    expect(sameInode(fs, root, d)).toBe(false);
    expect((fs.stat(d) as FileStat & { dev?: number }).dev).toBeNumber();
    fs.release(d);
  });

  test("chmod and setTimes reject `file/` with ENOTDIR and accept `dir/`", () => {
    const fs = testVfs();
    fs.writeFile("/regular", "x", 0o600);
    fs.mkdirp("/folder");
    link(fs, "/folder-link", "folder");
    const root = fs.preopen("/");
    const rootFd = BigInt(kernelFd(fs, root));
    const chmod = (path: string) =>
      fs.client.invokeSync(VfsOpcode.CHMOD_AT, 0, rootFd, 0o644n, 0n, encodePathBytes(path)).errno;
    const touch = (path: string) =>
      fs.client.invokeSync(VfsOpcode.SET_TIMES_AT, 1 << 3, rootFd, 0n, 5n, encodePathBytes(path))
        .errno;

    expect(chmod("regular/")).toBe(Errno.ENOTDIR);
    expect(touch("regular/")).toBe(Errno.ENOTDIR);
    expect(fs.lookup("/regular")!.mode).toBe(0o600);
    expect(chmod("folder/")).toBe(0);
    expect(touch("folder/")).toBe(0);
    expect(chmod("folder-link/")).toBe(0);
    expect(touch("folder-link/")).toBe(0);
    expect(fs.lookup("/folder")!.mtime).toBe(5n);
  });
});
