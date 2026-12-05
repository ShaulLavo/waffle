import { afterEach, expect, test } from "bun:test";
import { TestVfs } from "./vfs-test-fs.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js";
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js";
import {
  RIGHTS_ALL,
  RIGHTS_SET_MODE,
  RIGHT_FD_FILESTAT_SET_MODE,
  RIGHT_FD_FILESTAT_SET_TIMES,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_PATH_FILESTAT_SET_MODE,
} from "../core/rights.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
});
function newFs(): TestVfs {
  const fs = new TestVfs();
  cleanup.push(() => fs.close());
  return fs;
}

const modeModule = guestModule("runtime_fs", [
  { name: "path_filestat_set_mode", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "fd_filestat_set_mode", parameters: ["i32", "i32"] },
]);
function modeGuest(fs: TestVfs) {
  const host = createPathOpenHost(fs);
  const instance = new WebAssembly.Instance(modeModule, host.wasi.imports(modeModule));
  const pathSetMode = guestFunction(instance, "path_filestat_set_mode");
  const setFdMode = guestFunction(instance, "fd_filestat_set_mode");
  const setPathMode = (path: string, mode: number, flags = 1, fd = 3) => {
    const bytes = new TextEncoder().encode(path);
    new Uint8Array(host.memory.buffer).set(bytes, 1024);
    return pathSetMode(fd, 1024, bytes.length, flags, mode);
  };
  return { ...host, setPathMode, setFdMode, pathSetMode };
}
function modeHost(fs: TestVfs) {
  const host = modeGuest(fs);
  cleanup.push(() => host.wasi.descriptors.dispose());
  return host;
}
function file(fs: TestVfs, path = "/file") {
  fs.writeFile(path, "secret", 0o600);
  return fs.handleForNode(fs.lookup(path)!);
}

test("inode modes preserve execute, group and other bits with one effective principal", () => {
  const fs = newFs();
  const handle = file(fs);
  expect(fs.permissions(handle)).toEqual({
    mode: 0o600,
    modeSupported: 0o777,
    access: 6,
    accessSupported: 6,
  });
  expect(fs.permissions(fs.preopen("/"))).toEqual({
    mode: 0o755,
    modeSupported: 0o1777,
    access: 7,
    accessSupported: 7,
  });
  expect(fs.setMode(handle, 0o177)).toBe(0);
  expect(fs.permissions(handle)?.mode).toBe(0o177);
  expect(fs.permissions(handle)?.access).toBe(0);
  expect(fs.setMode(handle, 0o4000)).toBe(58);
  expect(fs.setMode(handle, -1)).toBe(28);
});

test("R1 directory names keep ordinary modes and sticky remains real inode policy", () => {
  const fs = newFs();
  const root = fs.preopen("/");
  for (const path of ["/tmp", "/bin"]) {
    fs.mkdirp(path, 0o700);
    const handle = fs.handleForNode(fs.lookup(path)!);
    expect(fs.permissions(handle)).toEqual({
      mode: 0o700,
      modeSupported: 0o1777,
      access: 7,
      accessSupported: 7,
    });
  }
  const directory = fs.resolve(root, "tmp");
  if (typeof directory === "number" || directory.node === undefined) throw new Error("missing tmp");
  expect(fs.setMode(directory.node, 0o1700)).toBe(0);
  file(fs, "/tmp/own-file");
  expect(fs.permissions(directory.node)?.mode).toBe(0o1700);
  const entry = fs.resolve(root, "tmp/own-file");
  if (typeof entry === "number") throw new Error("missing own file");
  expect(fs.removePath(entry, false)).toBe(0);
  expect(fs.resolve(root, "tmp/own-file")).toMatchObject({ node: undefined });
});

test("open handles retain access while namespace traversal enforces modes", () => {
  const fs = newFs();
  const handle = file(fs, "/dir/file");
  const root = fs.preopen("/");
  const dir = fs.handleForNode(fs.lookup("/dir")!);
  expect(fs.setMode(handle, 0)).toBe(0);
  expect(fs.permissions(handle)?.access).toBe(0);
  expect(fs.read(handle, [new Uint8Array(6)], 0)).toBe(6);
  expect(fs.write(handle, [new Uint8Array([1])], 0)).toBe(1);
  expect(fs.resize(handle, 0, true)).toBe(2);
  expect(fs.setMode(dir, 0o400)).toBe(0);
  expect(fs.resolve(root, "dir/file")).toBe(2);
  expect(fs.resolve(root, "missing")).toMatchObject({ node: undefined });
  expect(fs.resolve(root, "missing/file")).toBe(44);
  expect(() => fs.writeFile("/dir/new", "denied")).toThrow();
  expect(fs.setMode(dir, 0o1700)).toBe(0);
  expect(fs.permissions(dir)?.mode).toBe(0o1700);
  const resolved = fs.resolve(root, "dir/file");
  if (typeof resolved === "number" || resolved.node === undefined) throw new Error("missing file");
  expect(fs.stat(resolved.node).ino).toBe(fs.stat(handle).ino);
});

test("guest chmod follows symlinks and changes the shared hard-link inode", () => {
  const fs = newFs();
  const target = file(fs, "/target");
  const original = fs.resolveAbsolute("/target");
  const alias = fs.resolveAbsolute("/alias");
  const link = fs.resolveAbsolute("/link");
  if (typeof original === "number" || typeof alias === "number" || typeof link === "number")
    throw new Error("could not resolve fixture paths");
  expect(fs.link(original, alias)).toBe(0);
  expect(fs.symlink(link, "alias")).toBe(0);
  const host = modeHost(fs);
  expect(host.setPathMode("link", 0o754)).toBe(0);
  expect(fs.stat(target)).toMatchObject({ mode: 0o754, nlink: 2 });
  expect(fs.stat(fs.handleForNode(fs.lookup("/link", false)!)).mode).toBe(0o777);
  expect(host.setPathMode("link", 0o600, 0)).toBe(58);
  expect(host.setPathMode("target/", 0o600)).toBe(54);
  expect(host.setPathMode("target", 0o4754)).toBe(58);
  expect(host.setPathMode("target", 0o600, 2)).toBe(58);
  expect(host.setPathMode("absent", 0o600)).toBe(44);
  expect(host.setPathMode("tar\0get", 0o600)).toBe(28);
  expect(host.pathSetMode(3, 0xfffffff0, 32, 1, 0o600)).toBe(21);
  expect(fs.stat(target).mode).toBe(0o754);
  expect(host.setRights(3, RIGHTS_ALL, RIGHTS_ALL)).toBe(0);
  expect(host.setPathMode("target", 0o400)).toBe(76);
  expect(fs.stat(target).mode).toBe(0o754);
});

test("guest fchmod acts on a retained file after unlink and respects stripped rights", () => {
  const fs = newFs();
  const target = file(fs);
  const host = modeHost(fs);
  const fileModeRight = RIGHT_FD_FILESTAT_SET_MODE;
  const base = RIGHT_FD_READ | RIGHT_FD_FILESTAT_SET_TIMES;
  const other = host.openRaw(3, "file", { base, inheriting: 0n });
  expect(other.errno).toBe(0);
  expect(host.setFdMode(other.fd, 0o640)).toBe(76);
  const retained = host.openRaw(3, "file", { base: base | fileModeRight, inheriting: 0n });
  expect(retained.errno).toBe(0);
  const path = fs.resolveAbsolute("/file");
  if (typeof path === "number") throw new Error(`resolve errno ${path}`);
  expect(fs.removePath(path, false)).toBe(0);
  expect(host.setFdMode(retained.fd, 0o640)).toBe(0);
  expect(fs.stat(target)).toMatchObject({ mode: 0o640, nlink: 0 });
  expect(host.setRights(retained.fd, base, 0n)).toBe(0);
  expect(host.setFdMode(retained.fd, 0o600)).toBe(76);
  expect(host.wasi.fdReopen(retained.fd, 0, 0, fileModeRight, 128)).toBe(76);
  expect(fs.stat(target).mode).toBe(0o640);
});

const statModule = guestModule("wasi_snapshot_preview1", [
  { name: "path_filestat_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
]);

test("Preview 1 filestat carries permission bits in its padding word after chmod", () => {
  const fs = newFs();
  file(fs, "/target");
  const link = fs.resolveAbsolute("/link");
  if (typeof link === "number") throw new Error(`resolve errno ${link}`);
  expect(fs.symlink(link, "target")).toBe(0);
  const host = modeHost(fs);
  const instance = new WebAssembly.Instance(statModule, host.wasi.imports(statModule));
  const pathStat = guestFunction(instance, "path_filestat_get");
  const fdStat = guestFunction(instance, "fd_filestat_get");
  const marked = (mode: number) => 0x8000_0000 + mode;
  const modeWord = (path: string, flags: number) => {
    const bytes = new TextEncoder().encode(path);
    new Uint8Array(host.memory.buffer).set(bytes, 1024);
    new Uint8Array(host.memory.buffer, 2048, 64).fill(0);
    expect(pathStat(3, flags, 1024, bytes.length, 2048)).toBe(0);
    return new DataView(host.memory.buffer).getUint32(2048 + 20, true);
  };
  expect(modeWord("target", 1)).toBe(marked(0o600));
  expect(host.setPathMode("target", 0o754)).toBe(0);
  expect(modeWord("link", 1)).toBe(marked(0o754));
  expect(modeWord("link", 0)).toBe(marked(0o777));
  const base = RIGHTS_ALL | RIGHT_FD_FILESTAT_SET_MODE;
  const opened = host.openRaw(3, "target", { base, inheriting: 0n });
  expect(opened.errno).toBe(0);
  expect(host.setFdMode(opened.fd, 0o640)).toBe(0);
  expect(fdStat(opened.fd, 2048)).toBe(0);
  expect(new DataView(host.memory.buffer).getUint32(2048 + 20, true)).toBe(marked(0o640));
});

test.each(["dev/fd", "proc/self/fd", "dev//fd"])(
  "regular-file %s opens with the libc rights request and an independent offset",
  (directory) => {
    const fs = newFs();
    fs.writeFile("/file", "one\ntwo\n");
    const host = modeHost(fs);
    const original = host.openRaw(3, "file", { base: RIGHT_FD_READ, inheriting: 0n });
    expect(original.errno).toBe(0);
    expect(host.readAll(original.fd, 4)).toBe("one\n");

    const inheriting = host.wasi.descriptors.get(3)!.rightsInheriting;
    const base = inheriting & ~RIGHT_FD_WRITE;
    const reopened = host.openRaw(3, `${directory}/${original.fd}`, { base, inheriting });
    expect(reopened.errno).toBe(0);
    expect(host.wasi.descriptors.get(reopened.fd)?.rightsBase).toBe(base & ~RIGHTS_SET_MODE);
    expect(host.wasi.descriptors.get(reopened.fd)?.rightsInheriting).toBe(
      inheriting & ~RIGHTS_SET_MODE,
    );
    expect(host.setFdMode(reopened.fd, 0o644)).toBe(76);
    expect(host.readAll(reopened.fd)).toBe("one\ntwo\n");
    expect(host.readAll(original.fd)).toBe("two\n");
  },
);

test("regular-file aliases preserve requested mode rights from the source", () => {
  const fs = newFs();
  file(fs);
  const host = modeHost(fs);
  const base = RIGHT_FD_READ | RIGHT_FD_FILESTAT_SET_MODE;
  const source = host.openRaw(3, "file", { base, inheriting: RIGHT_PATH_FILESTAT_SET_MODE });
  expect(source.errno).toBe(0);
  const reopened = host.openRaw(3, `dev/fd/${source.fd}`, {
    base: base | RIGHT_PATH_FILESTAT_SET_MODE,
    inheriting: RIGHTS_SET_MODE,
  });
  expect(reopened.errno).toBe(0);
  expect(host.wasi.descriptors.get(reopened.fd)?.rightsBase).toBe(base);
  expect(host.wasi.descriptors.get(reopened.fd)?.rightsInheriting).toBe(
    RIGHT_PATH_FILESTAT_SET_MODE,
  );
  expect(host.setFdMode(reopened.fd, 0o640)).toBe(0);
});

test("the path mode right works independently of file-stat and data access", () => {
  const fs = newFs();
  const target = file(fs, "/dir/file");
  const dir = fs.handleForNode(fs.lookup("/dir")!);
  const host = modeHost(fs);
  expect(host.setRights(3, RIGHT_PATH_FILESTAT_SET_MODE, 0n)).toBe(0);
  expect(host.setPathMode("dir", 0o1777)).toBe(0);
  expect(fs.stat(dir).mode).toBe(0o1777);
  expect(host.setPathMode("dir", 0o666)).toBe(0);
  expect(host.setPathMode("dir/file", 0o700)).toBe(2);
  expect(fs.stat(target).mode).toBe(0o600);
  expect(host.setPathMode("dir", 0o700)).toBe(0);
  expect(host.setPathMode("dir/file", 0o700)).toBe(0);
  expect(fs.stat(target).mode).toBe(0o700);
});

test("actual Wasm query distinguishes missing, denied, unsupported and capability errors", async () => {
  const { permissionsHost } = await import("./fixtures/permissions-guest.js");
  const fs = newFs();
  const handle = file(fs, "/dir/file");
  fs.mkdirp("/tmp", 0o700);
  fs.mkdirp("/bin", 0o700);
  const host = permissionsHost(fs);
  cleanup.push(() => host.wasi.descriptors.dispose());
  expect(host.call("dir/file")).toBe(0);
  expect(host.words()).toEqual([0o600, 0o777, 6, 6]);
  expect(host.call("tmp")).toBe(0);
  expect(host.words()).toEqual([0o700, 0o1777, 7, 7]);
  expect(host.call("bin")).toBe(0);
  expect(host.words()).toEqual([0o700, 0o1777, 7, 7]);
  expect(fs.setMode(handle, 0)).toBe(0);
  expect(host.call("dir/file")).toBe(0);
  expect(host.words()).toEqual([0, 0o777, 0, 6]);
  const bytes = new Uint8Array(host.memory.buffer);
  bytes.fill(0xa5, 512, 592);
  const unchanged = Array.from(bytes.subarray(512, 592));
  const failures = [
    ["absent", 0, 3, 512, 44],
    ["absent/child", 0, 3, 512, 44],
    ["dir/file", 2, 3, 512, 58],
    ["dir/file", 0, 999, 512, 8],
    ["dir/file", 0, 3, 65530, 21],
    ["dir/\0file", 0, 3, 512, 28],
    ["/dir/file", 0, 3, 512, 63],
    ["", 0, 3, 512, 28],
  ] as const;
  for (const [path, flags, fd, out, error] of failures) {
    expect(host.call(path, flags, fd, out)).toBe(error);
    expect(Array.from(bytes.subarray(512, 592))).toEqual(unchanged);
  }
  bytes.set([0xff], 256);
  expect(Number(host.query(3, 256, 1, 0, 512))).toBe(44);
  expect(Array.from(bytes.subarray(512, 592))).toEqual(unchanged);
  const dir = fs.handleForNode(fs.lookup("/dir")!);
  expect(fs.setMode(dir, 0o600)).toBe(0);
  expect(host.call("dir/file")).toBe(2);
  expect(Array.from(bytes.subarray(512, 592))).toEqual(unchanged);
  expect(host.call("dir/../tmp")).toBe(2);
  expect(Array.from(bytes.subarray(512, 592))).toEqual(unchanged);
  expect(host.call("dir")).toBe(0);
  expect(host.words()).toEqual([0o600, 0o1777, 6, 7]);
  bytes.fill(0xa5, 512, 592);
  host.wasi.descriptors.get(3)!.rightsBase = 0n;
  expect(host.call("dir/file")).toBe(76);
  expect(Array.from(bytes.subarray(512, 592))).toEqual(unchanged);
});

test("WASI permission queries use the requested final symlink lookup", async () => {
  const { permissionsHost } = await import("./fixtures/permissions-guest.js");
  const fs = newFs();
  const target = file(fs, "/target");
  expect(fs.setMode(target, 0o400)).toBe(0);
  for (const [path, destination] of [
    ["/link", "target"],
    ["/dangling", "absent"],
  ] as const) {
    const resolved = fs.resolveAbsolute(path);
    if (typeof resolved === "number") throw new Error(`resolve errno ${resolved}`);
    expect(fs.symlink(resolved, destination)).toBe(0);
  }
  const host = permissionsHost(fs);
  cleanup.push(() => host.wasi.descriptors.dispose());
  expect(host.call("link", 0)).toBe(0);
  expect(host.words()[0]).toBe(0o777);
  expect(host.call("link", 1)).toBe(0);
  expect(host.words()).toEqual([0o400, 0o777, 4, 6]);
  expect(host.call("dangling", 0)).toBe(0);
  expect(host.call("dangling", 1)).toBe(44);
});

test("query reports an adapter without metadata as unsupported and leaves output intact", async () => {
  const { permissionsHost } = await import("./fixtures/permissions-guest.js");
  const fs = newFs();
  file(fs);
  Object.defineProperty(fs, "permissions", { value: undefined });
  const host = permissionsHost(fs);
  cleanup.push(() => host.wasi.descriptors.dispose());
  new Uint8Array(host.memory.buffer).fill(0xa5, 512, 528);
  expect(host.call("file")).toBe(58);
  expect(host.words()).toEqual(Array(4).fill(0xa5a5a5a5));
});

test("WASI propagates inode directory denial separately from descriptor rights", async () => {
  const { atomicHost } = await import("./fixtures/wasi-atomic-host.js");
  const fs = newFs();
  const handle = file(fs);
  const h = atomicHost(fs);
  cleanup.push(() => h.wasi.descriptors.dispose());
  expect(fs.setMode(handle, 0o400)).toBe(0);
  expect(h.open("file").error).toBe(2);
  const entry = h.wasi.descriptors.get(3)!;
  entry.rightsBase = 0n;
  expect(h.open("file").error).toBe(76);
});

test("permission query snapshots UTF-8 paths from shared guest memory", async () => {
  const { permissionsHost } = await import("./fixtures/permissions-guest.js");
  const fs = newFs();
  file(fs, "/café");
  const host = permissionsHost(fs, true);
  cleanup.push(() => host.wasi.descriptors.dispose());
  expect(host.call("café")).toBe(0);
  expect(host.words()).toEqual([0o600, 0o777, 6, 6]);
});

test("WASI directory listing separates inode denial from capability denial", async () => {
  const { atomicHost } = await import("./fixtures/wasi-atomic-host.js");
  const fs = newFs();
  fs.mkdirp("/dir");
  const node = fs.lookup("/dir")!;
  const host = atomicHost(fs);
  cleanup.push(() => host.wasi.descriptors.dispose());
  const opened = host.open("dir");
  expect(opened.error).toBe(0);
  expect(fs.setMode(fs.handleForNode(node), 0o300)).toBe(0);
  expect(host.calls.fd_readdir!(opened.fd, 1024, 128, 0n, 2048)).toBe(2);
  host.wasi.descriptors.get(opened.fd)!.rightsBase = 0n;
  expect(host.calls.fd_readdir!(opened.fd, 1024, 128, 0n, 2048)).toBe(76);
  expect(host.errors).toEqual([]);
});

test("host overwrite requires search on the immediate parent", () => {
  const fs = newFs();
  const handle = file(fs, "/locked/file");
  const directory = fs.handleForNode(fs.lookup("/locked")!);
  expect(fs.setMode(directory, 0o600)).toBe(0);
  expect(fs.resolve(fs.preopen("/"), "locked/file")).toBe(2);
  expect(() => fs.writeFile("/locked/file", "after")).toThrow("13");
  expect(fs.setMode(directory, 0o700)).toBe(0);
  expect(fs.read(handle, [new Uint8Array(6)], 0)).toBe(6);
  expect(new TextDecoder().decode(fs.readFile("/locked/file")!)).toBe("secret");
  expect(fs.permissions(handle)?.mode).toBe(0o600);
});

for (const shared of [false, true]) {
  test(`permission query preserves filename BOM with shared=${shared}`, async () => {
    const { permissionsHost } = await import("./fixtures/permissions-guest.js");
    const fs = newFs();
    file(fs, "/file");
    const handle = file(fs, "/\ufefffile");
    expect(fs.setMode(handle, 0)).toBe(0);
    const host = permissionsHost(fs, shared);
    cleanup.push(() => host.wasi.descriptors.dispose());
    expect(host.call("\ufefffile")).toBe(0);
    expect(host.words()).toEqual([0, 0o777, 0, 6]);
    expect(host.call("file")).toBe(0);
    expect(host.words()).toEqual([0o600, 0o777, 6, 6]);
  });
}

test("worker connections observe chmod and retain open-file access", async () => {
  const filesystem = new SharedFilesystem({ storage: "memory" });
  const worker = new Worker(
    new URL("./fixtures/filesystem-permissions-worker.ts", import.meta.url).href,
  );
  try {
    await filesystem.writeFile("/file", new TextEncoder().encode("secret"));
    const owner = new VfsRuntimeClient(filesystem.fork());
    try {
      const root = owner.preopen("/");
      const path = owner.resolve(root, "file");
      if (typeof path === "number" || path.node === undefined) throw new Error("missing file");
      const connection = filesystem.fork();
      const next = () =>
        new Promise<unknown>((resolve, reject) => {
          worker.onmessage = (event) => resolve(event.data);
          worker.onerror = reject;
        });
      const ready = next();
      worker.postMessage(connection, [connection.port]);
      expect(await ready).toEqual({ ready: true });
      expect(owner.setMode(path.node, 0)).toBe(0);
      const result = next();
      worker.postMessage({ inspect: true });
      expect(await result).toEqual({
        errno: 0,
        words: [0, 0o777, 0, 6],
        permissions: { mode: 0, modeSupported: 0o777, access: 0, accessSupported: 6 },
        read: 6,
        write: 1,
        resize: 2,
        prior: Array.from(new TextEncoder().encode("secret")),
      });
    } finally {
      owner.dispose();
    }
  } finally {
    worker.terminate();
    await filesystem.dispose();
  }
});
