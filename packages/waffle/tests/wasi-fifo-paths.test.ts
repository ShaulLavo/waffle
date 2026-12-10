import { afterEach, expect, test } from "bun:test";
import {
  EEXIST,
  EINVAL,
  EISDIR,
  ENOENT,
  ENOTDIR,
  ENOTSUP,
  SUCCESS,
} from "../core/control/errno.js";
import { NodeKinds } from "../core/node-kinds.js";
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js";
import { Wasi } from "../core/wasi.js";
import { O_CREAT, O_DIRECTORY, O_EXCL, O_TRUNC } from "../core/wasi/constants.js";
import { installLibcProfile } from "../core/wasi/libc-profile.js";
import { Errno } from "../vfs/errno.js";
import { FtruncateFlagBit, VfsOpcode } from "../vfs/transport/lane-layout.js";
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js";
import { TestVfs } from "./vfs-test-fs.js";

// Preview 1 calls on FIFOs and on names a create call makes. A call that creates its final
// component reports an existing entry as EEXIST even behind a trailing slash, while a plain lookup
// of the same name keeps ENOTDIR, and an O_CREAT open of it is EISDIR. Every open of a FIFO fails ENOTSUP after the errors Linux reports
// first, and truncating one fails EINVAL without opening it. Expected values come from Linux 7.2.
const ROOT = 3;
const PATH = 128;
const OTHER = 512;
const OUT = 1024;
const encoder = new TextEncoder();

const preview1 = guestModule("wasi_snapshot_preview1", [
  { name: "path_create_directory", parameters: ["i32", "i32", "i32"] },
  { name: "path_filestat_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "path_link", parameters: ["i32", "i32", "i32", "i32", "i32", "i32", "i32"] },
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
  { name: "path_symlink", parameters: ["i32", "i32", "i32", "i32", "i32"] },
]);
const runtimeFs = guestModule("runtime_fs", [
  { name: "path_mkfifo", parameters: ["i32", "i32", "i32", "i32"] },
]);

const filesystems: TestVfs[] = [];
afterEach(() => {
  for (const fs of filesystems.splice(0)) fs.close();
});

function guest() {
  const fs = new TestVfs();
  filesystems.push(fs);
  fs.writeFile("/file", "x");
  fs.mkdirp("/dir", 0o755);
  const memory = new WebAssembly.Memory({ initial: 4 });
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: { "/": "/" },
    namespaces: { env: { memory } },
    stdout() {},
    stderr() {},
    sleep() {},
  });
  installLibcProfile(wasi);
  const standard = new WebAssembly.Instance(preview1, wasi.imports(preview1));
  const extension = new WebAssembly.Instance(runtimeFs, wasi.imports(runtimeFs));
  wasi.start(standard);
  const bytes = new Uint8Array(memory.buffer);
  const put = (name: string, at = PATH) => {
    const encoded = encoder.encode(name);
    bytes.set(encoded, at);
    return encoded.length;
  };
  const call = (name: string, ...args: (number | bigint)[]) =>
    guestFunction(standard, name)(...args);
  const links = [
    ["nowhere", "dangling"],
    ["loop", "loop"],
    ["missing/x", "deep"],
  ] as const;
  for (const [target, name] of links) {
    expect(call("path_symlink", OTHER, put(target, OTHER), ROOT, PATH, put(name))).toBe(SUCCESS);
  }
  return {
    fs,
    mkdir: (name: string) => call("path_create_directory", ROOT, PATH, put(name)),
    mkfifo: (name: string) => guestFunction(extension, "path_mkfifo")(ROOT, PATH, put(name), 0o644),
    symlink: (name: string) =>
      call("path_symlink", OTHER, put("target", OTHER), ROOT, PATH, put(name)),
    link: (name: string) =>
      call("path_link", ROOT, 0, OTHER, put("file", OTHER), ROOT, PATH, put(name)),
    open: (name: string, oflags: number, rights = RIGHT_FD_WRITE) =>
      call("path_open", ROOT, 1, PATH, put(name), oflags, rights, 0n, 0, OUT),
    stat: (name: string) => call("path_filestat_get", ROOT, 1, PATH, put(name), OUT),
  };
}

test("creating an existing entry behind a trailing slash fails EEXIST", () => {
  const g = guest();
  expect(g.mkfifo("fifo")).toBe(SUCCESS);
  // A trailing slash makes the lookup follow a final link: a dangling one finds nothing, a loop
  // fails ELOOP, and one through a missing directory fails ENOENT. Each is still an existing entry.
  for (const name of ["file/", "fifo/", "dir/", "dangling/", "loop/", "deep/", "file//"]) {
    expect([name, g.mkdir(name)]).toEqual([name, EEXIST]);
    expect([name, g.mkfifo(name)]).toEqual([name, EEXIST]);
    expect([name, g.symlink(name)]).toEqual([name, EEXIST]);
    expect([name, g.link(name)]).toEqual([name, EEXIST]);
  }
});

test("a trailing slash keeps ENOTDIR for lookups and ENOENT for a missing name", () => {
  const g = guest();
  expect(g.stat("file/")).toBe(ENOTDIR);
  expect(g.mkdir("file/sub/")).toBe(ENOTDIR);
  expect(g.mkdir("file/sub")).toBe(ENOTDIR);
  expect(g.mkfifo("new/")).toBe(ENOENT);
  expect(g.symlink("new/")).toBe(ENOENT);
  expect(g.link("new/")).toBe(ENOENT);
  expect(g.stat("new")).toBe(ENOENT);
  expect(g.mkdir("new/")).toBe(SUCCESS);
});

test("an O_CREAT open of a name ending in a slash is EISDIR and creates nothing", () => {
  const g = guest();
  expect(g.mkfifo("fifo")).toBe(SUCCESS);
  const names = ["file/", "dir/", "fifo/", "dangling/", "loop/", "deep/", "new/", "file//"];
  for (const name of names) {
    expect([name, g.open(name, O_CREAT)]).toEqual([name, EISDIR]);
    expect([name, g.open(name, O_CREAT | O_EXCL)]).toEqual([name, EISDIR]);
  }
  // A parent error comes first: the slash only decides the last component.
  expect(g.open("file/x/", O_CREAT)).toBe(ENOTDIR);
  expect(g.open("missing/x/", O_CREAT)).toBe(ENOENT);
  expect(g.stat("new")).toBe(ENOENT);
  expect(g.stat("missing")).toBe(ENOENT);
});

test("every open of a FIFO fails without changing it", () => {
  const g = guest();
  expect(g.mkfifo("fifo")).toBe(SUCCESS);
  const opens: [string, number, bigint, number][] = [
    ["read", 0, RIGHT_FD_READ, ENOTSUP],
    ["write", 0, RIGHT_FD_WRITE, ENOTSUP],
    // Linux ignores O_TRUNC on a FIFO, so the open never truncates it first.
    ["truncate", O_TRUNC, RIGHT_FD_WRITE, ENOTSUP],
    ["create", O_CREAT, RIGHT_FD_WRITE, ENOTSUP],
    ["exclusive", O_CREAT | O_EXCL, RIGHT_FD_WRITE, EEXIST],
    ["directory", O_DIRECTORY, RIGHT_FD_READ, ENOTDIR],
  ];
  for (const [label, oflags, rights, errno] of opens) {
    expect([label, g.open("fifo", oflags, rights)]).toEqual([label, errno]);
  }
  const fifo = g.fs.resolve(g.fs.preopen("/"), "fifo", true, true);
  if (typeof fifo === "number" || fifo.node === undefined) throw new Error("missing FIFO");
  expect(g.fs.stat(fifo.node)).toMatchObject({ kind: NodeKinds.FIFO, size: 0 });
});

test("truncating a FIFO by name fails EINVAL without opening it", () => {
  const g = guest();
  expect(g.mkfifo("fifo")).toBe(SUCCESS);
  const root = g.fs.preopen("/");
  const fifo = g.fs.resolve(root, "fifo", true, true);
  if (typeof fifo === "number" || fifo.node === undefined) throw new Error("missing FIFO");
  // An open would answer ENOTSUP, so EINVAL shows the kernel refused the name before opening it.
  expect(g.fs.resize(fifo.node, 0, true)).toBe(EINVAL);
  const rooted = g.fs.client.invokeSync(
    VfsOpcode.TRUNCATE_AT,
    FtruncateFlagBit.ROOTED,
    -1n,
    0n,
    0n,
    encoder.encode("/fifo"),
  );
  expect(rooted.errno).toBe(Errno.EINVAL);
  expect(g.fs.stat(fifo.node)).toMatchObject({ kind: NodeKinds.FIFO, size: 0 });
  // A directory keeps open's EISDIR, and a regular file still truncates.
  const dir = g.fs.resolve(root, "dir", true, true);
  if (typeof dir === "number" || dir.node === undefined) throw new Error("missing directory");
  expect(g.fs.resize(dir.node, 0, true)).not.toBe(EINVAL);
  const file = g.fs.resolve(root, "file", true, true);
  if (typeof file === "number" || file.node === undefined) throw new Error("missing file");
  expect(g.fs.resize(file.node, 0, true)).toBe(SUCCESS);
  expect(g.fs.stat(file.node).size).toBe(0);
});
