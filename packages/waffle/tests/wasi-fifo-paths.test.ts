import { afterEach, expect, test } from "bun:test";
import {
  EACCES,
  EEXIST,
  EFBIG,
  EINVAL,
  EISDIR,
  ELOOP,
  EMFILE,
  ENOENT,
  ENOTDIR,
  ENOTSUP,
  EPERM,
  EROFS,
  SUCCESS,
} from "../core/control/errno.js";
import { wasiErrnoName } from "../core/control/errno-names.js";
import { NodeKinds } from "../core/node-kinds.js";
import { RIGHT_FD_FILESTAT_GET, RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js";
import { FILESTAT_BYTES } from "../core/wasi/filestat.js";
import { Wasi } from "../core/wasi.js";
import {
  LOOKUP_SYMLINK_FOLLOW,
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
  O_TRUNC,
  O_WRITE,
} from "../core/wasi/constants.js";
import { installLibcProfile } from "../core/wasi/libc-profile.js";
import { Errno } from "../vfs/errno.js";
import { FtruncateFlagBit, VfsOpcode } from "../vfs/transport/lane-layout.js";
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js";
import {
  matrixExpected,
  matrixLine,
  matrixRows,
  MatrixSet,
} from "./fixtures/staged-open-matrix.js";
import { TestVfs } from "./vfs-test-fs.js";

// Preview 1 calls on FIFOs and on names a create call makes. A call that creates its final
// component reports an existing entry as EEXIST even behind a trailing slash, while a plain lookup
// of the same name keeps ENOTDIR, and an O_CREAT open of it is EISDIR. Without a page that makes
// FIFO pipes, every open of a FIFO fails ENOTSUP after the errors Linux reports first, and
// truncating one fails EINVAL without opening it. Expected values come from Linux 7.2.
const ROOT = 3;
const PATH = 128;
const OTHER = 512;
const OUT = 1024;
const encoder = new TextEncoder();
/** Preview 1 lookup flags: follow a final symbolic link, or not (`O_NOFOLLOW`). */
const FOLLOW = LOOKUP_SYMLINK_FOLLOW;
const NOFOLLOW = 0;

const preview1 = guestModule("wasi_snapshot_preview1", [
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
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
  { name: "path_truncate", parameters: ["i32", "i32", "i32", "i64"] },
  {
    name: "path_open_mode",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32", "i32"],
  },
  {
    name: "path_open_cooperative",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i64", "i32"],
  },
]);

const filesystems: TestVfs[] = [];
afterEach(() => {
  for (const fs of filesystems.splice(0)) fs.close();
});

function guest(options?: ConstructorParameters<typeof TestVfs>[0]) {
  const fs = new TestVfs(options);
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
    ["dir", "dirlink"],
    ["file", "filelink"],
  ] as const;
  for (const [target, name] of links) {
    expect(call("path_symlink", OTHER, put(target, OTHER), ROOT, PATH, put(name))).toBe(SUCCESS);
  }
  return {
    fs,
    /** The descriptor the last successful open wrote. */
    opened: () => new DataView(memory.buffer).getUint32(OUT, true),
    mkdir: (name: string) => call("path_create_directory", ROOT, PATH, put(name)),
    mkfifo: (name: string, mode = 0o644) =>
      guestFunction(extension, "path_mkfifo")(ROOT, PATH, put(name), mode),
    symlink: (name: string) =>
      call("path_symlink", OTHER, put("target", OTHER), ROOT, PATH, put(name)),
    link: (name: string, source = "file") =>
      call("path_link", ROOT, 0, OTHER, put(source, OTHER), ROOT, PATH, put(name)),
    open: (name: string, oflags: number, rights = RIGHT_FD_WRITE, lookup = FOLLOW) =>
      call("path_open", ROOT, lookup, PATH, put(name), oflags, rights, 0n, 0, OUT),
    stat: (name: string, lookup = FOLLOW) =>
      call("path_filestat_get", ROOT, lookup, PATH, put(name), OUT),
    fdStat: (fd: number) => call("fd_filestat_get", fd, OUT),
    /** The Preview 1 filestat the last successful stat wrote. */
    statRecord: () => Array.from(new Uint8Array(memory.buffer, OUT, FILESTAT_BYTES)),
    truncate: (name: string, size: bigint) =>
      guestFunction(extension, "path_truncate")(ROOT, PATH, put(name), size),
    openMode: (name: string, oflags: number, lookup = FOLLOW) =>
      guestFunction(extension, "path_open_mode")(
        ROOT,
        lookup,
        PATH,
        put(name),
        oflags,
        RIGHT_FD_WRITE,
        0n,
        0,
        0o644,
        OUT,
      ),
    cooperative: (name: string, oflags: number, lookup = FOLLOW, expectedAlias = -1n) =>
      guestFunction(extension, "path_open_cooperative")(
        ROOT,
        lookup,
        PATH,
        put(name),
        oflags,
        RIGHT_FD_WRITE,
        0n,
        0,
        expectedAlias,
        OUT,
      ),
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

test("a slashed O_CREAT open of a dot, the root or a /dev name answers as Linux", () => {
  const g = guest();
  // `.` and `..` name a directory that exists: EEXIST under O_EXCL, EISDIR without.
  for (const name of ["dir/./", "./", "dir/../", "dir/.//"]) {
    expect([name, g.open(name, O_CREAT)]).toEqual([name, EISDIR]);
    expect([name, g.open(name, O_CREAT | O_EXCL)]).toEqual([name, EEXIST]);
  }
  expect(g.open("file/./", O_CREAT | O_EXCL)).toBe(ENOTDIR);
  expect(g.open("missing/../", O_CREAT | O_EXCL)).toBe(ENOENT);
  // The descriptor namespace's names are entries too, so the slash makes them EISDIR.
  for (const name of ["dev/null/", "dev/fd/0/", "dev/stdin/"]) {
    expect([name, g.open(name, O_CREAT)]).toEqual([name, EISDIR]);
    expect([name, g.open(name, O_CREAT | O_EXCL)]).toEqual([name, EISDIR]);
  }
});

test("a guarded O_CREAT open of a name ending in a slash agrees with path_open", () => {
  const g = guest();
  expect(g.mkfifo("fifo")).toBe(SUCCESS);
  for (const name of ["file/", "dir/", "fifo/", "dangling/", "loop/", "deep/", "new/"]) {
    expect([name, g.cooperative(name, O_CREAT)]).toEqual([name, EISDIR]);
    expect([name, g.cooperative(name, O_CREAT | O_EXCL)]).toEqual([name, EISDIR]);
  }
  for (const name of ["dir/./", "dir/../"]) {
    expect([name, g.cooperative(name, O_CREAT)]).toEqual([name, EISDIR]);
    expect([name, g.cooperative(name, O_CREAT | O_EXCL)]).toEqual([name, EEXIST]);
  }
  expect(g.cooperative("dev/null/", O_CREAT)).toBe(EISDIR);
  expect(g.cooperative("file/x/", O_CREAT)).toBe(ENOTDIR);
  expect(g.cooperative("missing/x/", O_CREAT)).toBe(ENOENT);
  expect(g.stat("new")).toBe(ENOENT);
});

test("link looks its source up before the new name", () => {
  const g = guest();
  for (const name of ["file/", "file", "new/", "dir", "file/x"]) {
    expect([name, g.link(name, "missing")]).toEqual([name, ENOENT]);
  }
  expect(g.link("new", "file/")).toBe(ENOTDIR);
  expect(g.link("new", "dir")).toBe(EPERM);
  expect(g.link("file", "dir/")).toBe(EEXIST);
  expect(g.link("new", "dir/")).toBe(EPERM);
  expect(g.link("new", "dirlink/")).toBe(EPERM);
  expect(g.stat("new")).toBe(ENOENT);
});

test("without a page that makes pipes, every open of a FIFO fails without changing it", () => {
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

test("the kernel decides a FIFO open's access, with a read-only mount refusing no FIFO", () => {
  const g = guest({ readOnlyBindAt: "/ro" });
  expect(g.mkfifo("locked", 0o444)).toBe(SUCCESS);
  expect(g.mkfifo("open")).toBe(SUCCESS);
  // As Linux's build_open_flags, O_TRUNC asks for write permission, which the owner lacks here.
  expect(g.open("locked", O_TRUNC, RIGHT_FD_READ)).toBe(EACCES);
  expect(g.openMode("locked", O_WRITE)).toBe(EACCES);
  // An open the kernel allows reaches its FIFO open, which has no page to make the pipe here.
  expect(g.open("locked", 0, RIGHT_FD_READ)).toBe(ENOTSUP);
  // As Linux's sb_permission, a read-only mount refuses a write open of a file, not of a FIFO.
  expect(g.openMode("ro/file", O_WRITE)).toBe(EROFS);
  expect(g.openMode("ro/open", O_WRITE)).toBe(ENOTSUP);
  expect(g.open("ro/open", O_TRUNC, RIGHT_FD_READ)).toBe(ENOTSUP);
  expect(g.openMode("ro/locked", O_WRITE)).toBe(EACCES);
});

test("truncating a FIFO by name fails EINVAL without opening it", () => {
  const g = guest();
  expect(g.mkfifo("fifo")).toBe(SUCCESS);
  const root = g.fs.preopen("/");
  const fifo = g.fs.resolve(root, "fifo", true, true);
  if (typeof fifo === "number" || fifo.node === undefined) throw new Error("missing FIFO");
  // An open would answer ENOTSUP, so EINVAL shows the kernel refused the name before opening it.
  expect(g.fs.resize(fifo.node, 0n, true)).toBe(EINVAL);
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
  expect(g.fs.resize(dir.node, 0n, true)).not.toBe(EINVAL);
  const file = g.fs.resolve(root, "file", true, true);
  if (typeof file === "number" || file.node === undefined) throw new Error("missing file");
  expect(g.fs.resize(file.node, 0n, true)).toBe(SUCCESS);
  expect(g.fs.stat(file.node).size).toBe(0);
});

test("path_truncate sets a regular file's size and refuses a directory or FIFO by name", () => {
  const g = guest();
  expect(g.mkfifo("fifo")).toBe(SUCCESS);
  expect(g.truncate("file", 3n)).toBe(SUCCESS);
  expect(g.fs.readFile("/file")).toEqual(new Uint8Array([0x78, 0, 0]));
  expect(g.truncate("dirlink/", 0n)).toBe(EISDIR);
  expect(g.truncate("dir", 0n)).toBe(EISDIR);
  expect(g.truncate("fifo", 0n)).toBe(EINVAL);
  expect(g.truncate("missing", 0n)).toBe(ENOENT);
  expect(g.truncate("file/", 0n)).toBe(ENOTDIR);
  expect(g.truncate("dangling", 0n)).toBe(ENOENT);
  expect(g.truncate("file", 1n << 62n)).toBe(EFBIG);
  // A size of 2^63 or more is a negative off_t: EINVAL before the name is looked up.
  expect(g.truncate("file", 1n << 63n)).toBe(EINVAL);
  expect(g.truncate("missing", (1n << 64n) - 1n)).toBe(EINVAL);
  expect(g.truncate("missing", -1n)).toBe(EINVAL);
  expect(g.fs.readFile("/file")?.length).toBe(3);
});

test("path_truncate checks write permission before the size", () => {
  const g = guest();
  g.fs.writeFile("/readonly", "abc", 0o444);
  expect(g.truncate("readonly", 0n)).toBe(EACCES);
  expect(g.truncate("readonly", 1n << 62n)).toBe(EACCES);
  expect(g.fs.readFile("/readonly")?.length).toBe(3);
});

test("path_truncate leaves an oversize length to the kernel: EROFS, then EACCES, then EFBIG", () => {
  const g = guest({ readOnlyBindAt: "/ro" });
  g.fs.writeFile("/readonly", "abc", 0o444);
  for (const size of [0n, 1n << 62n]) {
    expect(g.truncate("ro/file", size)).toBe(EROFS);
    expect(g.truncate("ro/readonly", size)).toBe(EROFS);
  }
  expect(g.open("ro/file", 0, RIGHT_FD_READ)).toBe(SUCCESS);
  expect(g.truncate(`dev/fd/${g.opened()}`, 1n << 62n)).toBe(EROFS);
  expect(g.truncate("readonly", 1n << 62n)).toBe(EACCES);
  expect(g.truncate("file", 1n << 62n)).toBe(EFBIG);
  expect(g.fs.readFile("/file")?.length).toBe(1);
  expect(g.fs.readFile("/readonly")?.length).toBe(3);
});

test("root passes the permission check but not a read-only mount or the size limit", () => {
  const g = guest({ readOnlyBindAt: "/ro", uid: 0 });
  g.fs.writeFile("/readonly", "abc", 0o444);
  expect(g.truncate("ro/readonly", 1n << 62n)).toBe(EROFS);
  expect(g.truncate("readonly", 1n << 62n)).toBe(EFBIG);
  expect(g.truncate("readonly", 1n)).toBe(SUCCESS);
  expect(g.fs.readFile("/readonly")?.length).toBe(1);
});

test("a no-follow open of a stdio or descriptor name finds a symbolic link, as on Linux", () => {
  // /dev/stdin, /dev/stdout, /dev/stderr and /proc/self/fd/N are symbolic links on Linux, and
  // /dev/fd/N reaches one. O_NOFOLLOW finds the link: O_DIRECTORY refuses it with ENOTDIR, O_EXCL
  // with EEXIST, and anything else with ELOOP.
  const g = guest();
  const names = [
    ["dev/stdin", 0n],
    ["dev/stdout", 1n],
    ["dev/stderr", 2n],
    ["dev/fd/1", 1n],
    ["dev/fd/2", 2n],
    ["proc/self/fd/2", 2n],
  ] as const;
  for (const [name, logical] of names) {
    expect([name, g.open(name, 0, RIGHT_FD_WRITE, NOFOLLOW)]).toEqual([name, ELOOP]);
    expect([name, g.open(name, O_CREAT | O_TRUNC, RIGHT_FD_WRITE, NOFOLLOW)]).toEqual([
      name,
      ELOOP,
    ]);
    expect([name, g.open(name, O_DIRECTORY, 0n, NOFOLLOW)]).toEqual([name, ENOTDIR]);
    expect([name, g.open(name, O_CREAT | O_EXCL, RIGHT_FD_WRITE, NOFOLLOW)]).toEqual([
      name,
      EEXIST,
    ]);
    expect([name, g.openMode(name, O_WRITE, NOFOLLOW)]).toEqual([name, ELOOP]);
    // A cooperative guest confirms the alias it names; that open finds the link as well.
    expect([name, g.cooperative(name, 0, FOLLOW, logical)]).toEqual([name, SUCCESS]);
    expect([name, g.cooperative(name, 0, NOFOLLOW, logical)]).toEqual([name, ELOOP]);
    expect([name, g.cooperative(name, O_DIRECTORY, NOFOLLOW, logical)]).toEqual([name, ENOTDIR]);
  }
  // A regular file and a directory behind /dev/fd/N are reached through the same link, and a
  // trailing slash follows it.
  g.fs.writeFile("/data", "hello");
  expect(g.open("data", 0, RIGHT_FD_READ)).toBe(SUCCESS);
  const data = `dev/fd/${g.opened()}`;
  expect(g.open(data, 0, RIGHT_FD_READ, NOFOLLOW)).toBe(ELOOP);
  expect(g.open(data, O_TRUNC, RIGHT_FD_WRITE, NOFOLLOW)).toBe(ELOOP);
  expect(g.open("dir", O_DIRECTORY, 0n)).toBe(SUCCESS);
  const dir = `dev/fd/${g.opened()}`;
  expect(g.open(dir, O_DIRECTORY, 0n, NOFOLLOW)).toBe(ENOTDIR);
  expect(g.open(`${dir}/`, O_DIRECTORY, 0n, NOFOLLOW)).toBe(SUCCESS);
  // A real link is found the same way, dangling or not.
  expect(g.open("dirlink", 0, 0n, NOFOLLOW)).toBe(ELOOP);
  expect(g.open("dirlink", O_DIRECTORY, 0n, NOFOLLOW)).toBe(ENOTDIR);
  expect(g.open("dangling", O_DIRECTORY, 0n, NOFOLLOW)).toBe(ENOTDIR);
  expect(g.open("dirlink/", O_DIRECTORY, 0n, NOFOLLOW)).toBe(SUCCESS);
  // /dev/null is a device, not a link, and a missing descriptor is still missing.
  expect(g.open("dev/null", 0, RIGHT_FD_WRITE, NOFOLLOW)).toBe(SUCCESS);
  expect(g.open("dev/fd/99", 0, RIGHT_FD_WRITE, NOFOLLOW)).toBe(ENOENT);
  expect(g.fs.readFile("/data")?.length).toBe(5);
});

test("path_open of final links and descriptor names answers as Linux's open does", () => {
  // posix-spawn-exec.test.ts holds spawn open actions to the same native lines.
  const g = guest();
  expect(g.open("file", 0, RIGHT_FD_READ | RIGHT_FD_WRITE)).toBe(SUCCESS);
  expect(g.opened()).toBe(4);
  const oflags: Record<MatrixSet, number> = {
    [MatrixSet.RDONLY]: 0,
    [MatrixSet.DIRECTORY]: O_DIRECTORY,
    [MatrixSet.WRONLY]: O_WRITE,
    [MatrixSet.WR_CREAT]: O_WRITE | O_CREAT,
    [MatrixSet.WR_CREAT_EXCL]: O_WRITE | O_CREAT | O_EXCL,
    [MatrixSet.WR_TRUNC]: O_WRITE | O_TRUNC,
    [MatrixSet.RDONLY_TRUNC]: O_TRUNC,
    [MatrixSet.CREAT_DIRECTORY]: O_CREAT | O_DIRECTORY,
  };
  const lines = matrixRows().map((row) => {
    const name = row.path.replace(/^\//, "");
    const errno = g.openMode(name, oflags[row.set], row.follow ? FOLLOW : NOFOLLOW);
    // An O_CREAT through `dangling` makes its target, `/nowhere` here; each row starts without it.
    g.fs.remove("/nowhere");
    return matrixLine(row, errno === SUCCESS ? "ok" : (wasiErrnoName(errno) ?? String(errno)));
  });
  expect(lines).toEqual(matrixExpected());
});

test("an O_CREAT open of a stdio or descriptor name opens what it names", () => {
  // A shell's `echo x > /dev/stderr` opens O_WRONLY | O_CREAT | O_TRUNC. As on Linux, O_CREAT on
  // the existing name creates nothing, O_TRUNC leaves a stream alone, and O_EXCL finds the name.
  const g = guest();
  for (const name of ["dev/stdout", "dev/stderr", "dev/fd/1", "dev/fd/2", "proc/self/fd/2"]) {
    expect([name, g.open(name, O_CREAT | O_TRUNC)]).toEqual([name, SUCCESS]);
    expect([name, g.openMode(name, O_WRITE | O_CREAT | O_TRUNC)]).toEqual([name, SUCCESS]);
    expect([name, g.open(name, O_CREAT | O_EXCL)]).toEqual([name, EEXIST]);
    expect([name, g.openMode(name, O_WRITE | O_CREAT | O_EXCL)]).toEqual([name, EEXIST]);
  }
  // A regular file behind the name is opened again, and O_TRUNC empties it.
  g.fs.writeFile("/data", "hello");
  expect(g.open("data", 0, RIGHT_FD_READ | RIGHT_FD_WRITE)).toBe(SUCCESS);
  const data = `dev/fd/${g.opened()}`;
  expect(g.openMode(data, O_WRITE | O_CREAT)).toBe(SUCCESS);
  expect(g.fs.readFile("/data")?.length).toBe(5);
  expect(g.openMode(data, O_WRITE | O_CREAT | O_EXCL)).toBe(EEXIST);
  expect(g.openMode(data, O_WRITE | O_CREAT | O_TRUNC)).toBe(SUCCESS);
  expect(g.fs.readFile("/data")?.length).toBe(0);
  // A missing descriptor is still missing, and nothing is created under /dev.
  expect(g.open("dev/fd/99", O_CREAT | O_TRUNC)).toBe(ENOENT);
  expect(g.fs.readFile("/dev/fd/99")).toBeUndefined();
  // As Linux's name_to_int, a leading zero names no descriptor.
  for (const name of [`dev/fd/0${g.opened()}`, `proc/self/fd/0${g.opened()}`, "dev/fd/00"]) {
    expect([name, g.open(name, 0, RIGHT_FD_READ)]).toEqual([name, ENOENT]);
  }
});

test("stat follows a stdio or descriptor name to the open file, as Linux's magic links do", () => {
  // `[ -p /dev/stdin ]` and `stat /dev/fd/3` report what fstat of the descriptor reports.
  const g = guest();
  g.fs.writeFile("/data", "hello");
  expect(g.open("data", 0, RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET)).toBe(SUCCESS);
  const file = g.opened();
  expect(g.open("dir", O_DIRECTORY, RIGHT_FD_FILESTAT_GET)).toBe(SUCCESS);
  const dir = g.opened();
  const names: readonly (readonly [string, number])[] = [
    ["dev/stdin", 0],
    ["dev/stdout", 1],
    ["dev/stderr", 2],
    ["dev/fd/1", 1],
    [`dev/fd/${file}`, file],
    [`proc/self/fd/${file}`, file],
    [`dev/fd/${dir}`, dir],
  ];
  for (const [name, fd] of names) {
    expect([name, g.fdStat(fd)]).toEqual([name, SUCCESS]);
    const expected = g.statRecord();
    expect([name, g.stat(name)]).toEqual([name, SUCCESS]);
    expect([name, g.statRecord()]).toEqual([name, expected]);
    // Without the follow flag the name is the link itself, never the open file (lstat).
    expect([name, g.stat(name, NOFOLLOW)]).not.toEqual([name, SUCCESS]);
  }
  expect(g.stat("dev/fd/99")).toBe(ENOENT);
  expect(g.stat(`dev/fd/0${file}`)).toBe(ENOENT);
  expect(g.stat(`proc/self/fd/0${file}`)).toBe(ENOENT);
  expect(g.stat(`dev/fd/${file}/`)).toBe(ENOTDIR);
  // A trailing slash follows the link even without the follow flag, as on Linux.
  expect(g.stat(`dev/fd/${file}/`, NOFOLLOW)).toBe(ENOTDIR);
  expect(g.fdStat(dir)).toBe(SUCCESS);
  const dirRecord = g.statRecord();
  expect(g.stat(`dev/fd/${dir}/`, NOFOLLOW)).toBe(SUCCESS);
  expect(g.statRecord()).toEqual(dirRecord);
});

test("path_truncate reaches a descriptor's inode through /dev/fd and /proc/self/fd", () => {
  const g = guest();
  g.fs.writeFile("/data", "hello");
  expect(g.open("data", 0, RIGHT_FD_READ)).toBe(SUCCESS);
  const file = g.opened();
  expect(g.truncate(`dev/fd/${file}`, 3n)).toBe(SUCCESS);
  expect(g.fs.readFile("/data")?.length).toBe(3);
  expect(g.truncate(`proc/self/fd/${file}`, 1n)).toBe(SUCCESS);
  expect(g.fs.readFile("/data")?.length).toBe(1);
  expect(g.truncate(`dev/fd/${file}`, 1n << 62n)).toBe(EFBIG);
  expect(g.truncate(`dev/fd/${file}`, -1n)).toBe(EINVAL);
  expect(g.truncate(`dev/fd/${file}/`, 0n)).toBe(ENOTDIR);
  expect(g.open("dir", O_DIRECTORY, 0n)).toBe(SUCCESS);
  expect(g.truncate(`dev/fd/${g.opened()}`, 0n)).toBe(EISDIR);
  expect(g.truncate("dev/fd/99", 0n)).toBe(ENOENT);
  expect(g.truncate("dev/null", 0n)).toBe(EINVAL);
  expect(g.truncate("dev/stdin", 0n)).toBe(EINVAL);
  // Write permission is the inode's, not the descriptor's access mode.
  g.fs.writeFile("/readonly", "abc", 0o444);
  expect(g.open("readonly", 0, RIGHT_FD_READ)).toBe(SUCCESS);
  expect(g.truncate(`dev/fd/${g.opened()}`, 0n)).toBe(EACCES);
  expect(g.fs.readFile("/readonly")?.length).toBe(3);
});

test("path_truncate looks a name up as open does, so a physical /dev file is not truncated", () => {
  const g = guest();
  g.fs.mkdirp("/dev/fd");
  g.fs.writeFile("/dev/null", "abc");
  g.fs.writeFile("/dev/stdout", "abc");
  g.fs.writeFile(`/dev/fd/${ROOT}`, "abcdef");
  expect(g.truncate("dev/null", 0n)).toBe(EINVAL);
  expect(g.truncate("dev/stdout", 1n)).toBe(EINVAL);
  expect(g.truncate(`dev/fd/${ROOT}`, 0n)).toBe(EISDIR);
  expect(g.fs.readFile("/dev/null")?.length).toBe(3);
  expect(g.fs.readFile("/dev/stdout")?.length).toBe(3);
  expect(g.fs.readFile(`/dev/fd/${ROOT}`)?.length).toBe(6);
});

test("path_truncate of /dev/fd/N takes no descriptor, so a full table does not stop it", () => {
  const g = guest();
  g.fs.writeFile("/data", "hello");
  expect(g.open("data", 0, RIGHT_FD_READ)).toBe(SUCCESS);
  const file = g.opened();
  let status: number = SUCCESS;
  for (let opened = 0; status === SUCCESS && opened < 10_000; opened++) {
    status = g.open("data", 0, RIGHT_FD_READ);
  }
  expect(status).toBe(EMFILE);
  expect(g.truncate(`dev/fd/${file}`, 2n)).toBe(SUCCESS);
  expect(g.fs.readFile("/data")?.length).toBe(2);
});

test("path_open_mode's write bit refuses a directory, and O_CREAT does too", () => {
  const g = guest();
  for (const name of ["dir", "dirlink", "dir/", "dirlink/"]) {
    expect([name, g.openMode(name, O_WRITE)]).toEqual([name, EISDIR]);
    expect([name, g.openMode(name, O_WRITE | O_DIRECTORY)]).toEqual([name, EISDIR]);
  }
  expect(g.openMode("dir", O_CREAT)).toBe(EISDIR);
  expect(g.openMode("dir", O_CREAT | O_EXCL)).toBe(EEXIST);
  // As Linux 6.4 and later, O_CREAT | O_DIRECTORY is EINVAL before the lookup, on any name and
  // with or without O_EXCL, through every open call.
  const creatDirectory = O_CREAT | O_DIRECTORY;
  for (const name of ["dir", "dirlink", "dir/", "missing", "file"]) {
    for (const oflags of [creatDirectory, creatDirectory | O_EXCL]) {
      expect([name, g.open(name, oflags, 0n)]).toEqual([name, EINVAL]);
      expect([name, g.openMode(name, oflags)]).toEqual([name, EINVAL]);
      expect([name, g.cooperative(name, oflags)]).toEqual([name, EINVAL]);
    }
  }
  expect(g.fs.lookupHandle("/missing")).toBeUndefined();
  expect(g.open("dir", O_CREAT)).toBe(EISDIR);
  expect(g.openMode("dir", 0)).toBe(SUCCESS);
  expect(g.openMode("file", O_WRITE)).toBe(SUCCESS);
  // The same refusals through a descriptor's name.
  expect(g.open("dir", O_DIRECTORY, 0n)).toBe(SUCCESS);
  const dir = `dev/fd/${g.opened()}`;
  expect(g.openMode(dir, O_WRITE)).toBe(EISDIR);
  expect(g.openMode(dir, O_CREAT)).toBe(EISDIR);
  expect(g.open(dir, O_CREAT)).toBe(EISDIR);
  expect(g.open(dir, O_DIRECTORY, 0n)).toBe(SUCCESS);
  expect(g.open(dir, creatDirectory, 0n)).toBe(EINVAL);
  expect(g.open(dir, creatDirectory | O_EXCL, 0n)).toBe(EINVAL);
  expect(g.openMode(dir, creatDirectory)).toBe(EINVAL);
  expect(g.cooperative(dir, creatDirectory)).toBe(EINVAL);
  // The name exists, so O_EXCL finds it before the directory refusal.
  expect(g.open(dir, O_CREAT | O_EXCL)).toBe(EEXIST);
  // Only path_open_mode carries the bit.
  expect(g.open("file", O_WRITE)).toBe(EINVAL);
  expect(g.cooperative("file", O_WRITE)).toBe(EINVAL);
});
