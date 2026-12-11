import { afterEach, expect, test } from "bun:test";
import type { FileSystem } from "../core/filesystem.js";
import { TestVfs } from "./vfs-test-fs.js";
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js";
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js";
import { installLibcProfile } from "../core/wasi/libc-profile.js";
import {
  RIGHT_FD_FILESTAT_SET_SIZE,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHTS_ALL,
  RIGHTS_SET_MODE,
} from "../core/rights.js";

// Waffle's libc profile imports (docs/host-abi.md): creation with a mode, the process umask and
// the extended filestat.
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
});

const O_CREAT = 1;
const O_DIRECTORY = 2;
const O_EXCL = 4;
const FOLLOW = 1;
const EACCES = 2;
const ENOTCAPABLE = 76;
const PATH = 1024;
const OUT = 2048;
const STAT = 4096;

const profileModule = guestModule("runtime_fs", [
  { name: "umask", parameters: ["i32", "i32"] },
  {
    name: "path_open_mode",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32", "i32"],
  },
  { name: "path_create_directory_mode", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_filestat_ext", parameters: ["i32", "i32", "i32"] },
  { name: "path_filestat_ext", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
  { name: "path_access", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "path_filestat_set_mode", parameters: ["i32", "i32", "i32", "i32", "i32"] },
]);
const statModule = guestModule("wasi_snapshot_preview1", [
  { name: "path_filestat_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "fd_filestat_set_size", parameters: ["i32", "i64"] },
]);

interface ExtStat {
  readonly filetype: number;
  readonly flags: number;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly blocks: bigint;
}

function profileHost(wrap: (fs: TestVfs) => FileSystem = (fs) => fs) {
  const fs = new TestVfs();
  cleanup.push(() => fs.close());
  const host = createPathOpenHost(wrap(fs));
  cleanup.push(() => host.wasi.descriptors.dispose());
  installLibcProfile(host.wasi);
  const instance = new WebAssembly.Instance(profileModule, host.wasi.imports(profileModule));
  const stats = new WebAssembly.Instance(statModule, host.wasi.imports(statModule));
  const call = (name: string) => guestFunction(instance, name);
  const view = () => new DataView(host.memory.buffer);
  const path = (value: string) => {
    const bytes = new TextEncoder().encode(value);
    new Uint8Array(host.memory.buffer).set(bytes, PATH);
    return bytes.length;
  };
  const umask = (mask: number) => {
    expect(call("umask")(mask, OUT)).toBe(0);
    return view().getUint32(OUT, true);
  };
  const openMode = (
    dirfd: number,
    name: string,
    oflags: number,
    mode: number,
    rights = RIGHTS_ALL,
  ) => {
    const errno = call("path_open_mode")(
      dirfd,
      FOLLOW,
      PATH,
      path(name),
      oflags,
      rights,
      rights,
      0,
      mode,
      OUT,
    );
    return { errno, fd: errno === 0 ? view().getUint32(OUT, true) : -1 };
  };
  const mkdirMode = (dirfd: number, name: string, mode: number) =>
    call("path_create_directory_mode")(dirfd, PATH, path(name), mode);
  const ext = (): ExtStat => ({
    filetype: view().getUint8(STAT + 16),
    flags: view().getUint32(STAT + 64, true),
    mode: view().getUint32(STAT + 68, true),
    uid: view().getUint32(STAT + 72, true),
    gid: view().getUint32(STAT + 76, true),
    blocks: view().getBigUint64(STAT + 80, true),
  });
  const pathExt = (name: string, flags = FOLLOW, dirfd = 3): ExtStat => {
    new Uint8Array(host.memory.buffer, STAT, 96).fill(0xff);
    expect(call("path_filestat_ext")(dirfd, flags, PATH, path(name), STAT, 96)).toBe(0);
    return ext();
  };
  const fdExt = (fd: number): ExtStat => {
    new Uint8Array(host.memory.buffer, STAT, 96).fill(0xff);
    expect(call("fd_filestat_ext")(fd, STAT, 96)).toBe(0);
    return ext();
  };
  const preview1Padding = (name: string) => {
    new Uint8Array(host.memory.buffer, STAT, 64).fill(0xff);
    expect(guestFunction(stats, "path_filestat_get")(3, FOLLOW, PATH, path(name), STAT)).toBe(0);
    return Array.from(new Uint8Array(host.memory.buffer, STAT + 17, 7));
  };
  const setPathMode = (dirfd: number, name: string, mode: number) =>
    call("path_filestat_set_mode")(dirfd, PATH, path(name), FOLLOW, mode);
  const setSize = (fd: number, size: bigint) =>
    guestFunction(stats, "fd_filestat_set_size")(fd, size);
  /** Writes through the descriptor's own open file. */
  const write = (fd: number, text: string) => {
    const resource = host.wasi.descriptors.get(fd)!.resource as { handle: number };
    return fs.write(resource.handle, [new TextEncoder().encode(text)], 0);
  };
  return {
    fs,
    host,
    umask,
    openMode,
    mkdirMode,
    pathExt,
    fdExt,
    preview1Padding,
    setPathMode,
    setSize,
    write,
  };
}

/**
 * Wrap `fs` so another process creates `path` with 0444 and unlinks it just before the first
 * create reaches the kernel. Each create's exclusive flag is pushed onto `exclusive`.
 */
function rivalCreatesAndRemoves(
  fs: TestVfs,
  path: string,
  exclusive: (boolean | undefined)[],
): FileSystem {
  const create = fs.create.bind(fs);
  fs.create = (...args) => {
    if (exclusive.push(args[2]) === 1) {
      expect(typeof create(fs.resolveAbsolute(path), "file", true, undefined, 0o444)).toBe(
        "number",
      );
      expect(fs.remove(path)).toBe(true);
    }
    return create(...args);
  };
  return fs;
}

test("runtime_fs.umask exchanges the process's one live mask", () => {
  const { umask } = profileHost();
  // The test filesystem's process starts with mask 0.
  expect(umask(0o027)).toBe(0);
  expect(umask(0o1777)).toBe(0o027);
  expect(umask(0o022)).toBe(0o777);
});

test("creation applies the requested mode and the live umask in one step", () => {
  const { fs, umask, openMode, mkdirMode, pathExt } = profileHost();
  umask(0o027);
  const created = openMode(3, "file", O_CREAT | O_EXCL, 0o666);
  expect(created.errno).toBe(0);
  // The first stat anyone can make already sees the requested mode.
  expect(fs.stat(fs.handleForNode(fs.lookup("/file")!)).mode).toBe(0o640);
  expect(pathExt("file")).toMatchObject({ filetype: 4, flags: 7, mode: 0o640, blocks: 0n });
  expect(mkdirMode(3, "dir", 0o777)).toBe(0);
  expect(fs.stat(fs.handleForNode(fs.lookup("/dir")!)).mode).toBe(0o750);
  // An existing file keeps its mode.
  expect(openMode(3, "file", O_CREAT, 0o600).errno).toBe(0);
  expect(pathExt("file").mode).toBe(0o640);
  umask(0);
  expect(openMode(3, "open", O_CREAT, 0o666).errno).toBe(0);
  expect(pathExt("open").mode).toBe(0o666);
  umask(0o077);
  expect(openMode(3, "private", O_CREAT, 0o666).errno).toBe(0);
  expect(mkdirMode(3, "private-dir", 0o666)).toBe(0);
  expect(pathExt("private").mode).toBe(0o600);
  expect(pathExt("private-dir").mode).toBe(0o600);
});

test("the open that creates a read-only file may still write it; a later open may not", () => {
  const { umask, openMode, pathExt } = profileHost();
  umask(0o022);
  const created = openMode(3, "readonly", O_CREAT | O_EXCL, 0o444, RIGHT_FD_WRITE);
  expect(created.errno).toBe(0);
  expect(pathExt("readonly").mode).toBe(0o444);
  expect(openMode(3, "readonly", O_CREAT, 0o444, RIGHT_FD_WRITE).errno).toBe(EACCES);
  expect(openMode(3, "readonly", 0, 0, RIGHT_FD_WRITE).errno).toBe(EACCES);
  expect(openMode(3, "readonly", 0, 0, RIGHT_FD_READ).errno).toBe(0);
  expect(openMode(3, "zero", O_CREAT | O_EXCL, 0, RIGHT_FD_WRITE).errno).toBe(0);
  expect(pathExt("zero").mode).toBe(0);
});

test("a creating open that races a create and unlink gets the kernel's one answer", () => {
  // Another process creates the name with 0444 after this open saw it missing, then unlinks it
  // before the open reaches the kernel. The open then creates its own 0444 file and may write it.
  const exclusive: (boolean | undefined)[] = [];
  const { fs, host, umask, openMode, pathExt } = profileHost((inner) =>
    rivalCreatesAndRemoves(inner, "/race", exclusive),
  );
  umask(0o022);
  const opened = openMode(3, "race", O_CREAT, 0o444, RIGHT_FD_WRITE);
  expect(opened.errno).toBe(0);
  // One nonexclusive kernel open decides creation and access; there is no probe to lose.
  expect(exclusive).toEqual([false]);
  const descriptor = host.wasi.descriptors.get(opened.fd)!.resource as { handle: number };
  expect(fs.write(descriptor.handle, [new TextEncoder().encode("mine")], 0)).toBe(4);
  expect(new TextDecoder().decode(fs.readFile("/race"))).toBe("mine");
  expect(pathExt("race").mode).toBe(0o444);
  // A rival file that stays is an existing file: the same open is refused and leaves it alone.
  expect(openMode(3, "race", O_CREAT, 0o444, RIGHT_FD_WRITE).errno).toBe(EACCES);
  expect(new TextDecoder().decode(fs.readFile("/race"))).toBe("mine");
});

test("a writable descriptor may resize its file whatever the file's mode", () => {
  const { fs, umask, openMode, setPathMode, setSize, write } = profileHost();
  umask(0o022);
  const rights = RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_SET_SIZE;
  // A new read-only file: its creating open holds write access.
  const created = openMode(3, "created", O_CREAT | O_EXCL, 0o444, rights);
  expect(created.errno).toBe(0);
  expect(write(created.fd, "seven b")).toBe(7);
  expect(setSize(created.fd, 1n)).toBe(0);
  expect(fs.readFile("/created")?.length).toBe(1);
  // A file made read-only after a write open.
  const opened = openMode(3, "changed", O_CREAT | O_EXCL, 0o644, rights);
  expect(write(opened.fd, "seven b")).toBe(7);
  expect(setPathMode(3, "changed", 0o444)).toBe(0);
  expect(setSize(opened.fd, 2n)).toBe(0);
  expect(fs.readFile("/changed")?.length).toBe(2);
  // A new write open is still refused for both.
  expect(openMode(3, "created", 0, 0, rights).errno).toBe(EACCES);
  expect(openMode(3, "changed", 0, 0, rights).errno).toBe(EACCES);
});

test("creation through a dangling link gives the target the requested mode", () => {
  const { fs, umask, openMode, pathExt } = profileHost();
  const link = fs.resolve(fs.preopen("/"), "dangle", false);
  if (typeof link === "number") throw new Error(`resolve errno ${link}`);
  expect(fs.symlink(link, "target")).toBe(0);
  umask(0o022);
  expect(openMode(3, "dangle", O_CREAT, 0o604).errno).toBe(0);
  expect(pathExt("target").mode).toBe(0o604);
  expect(pathExt("dangle", 0)).toMatchObject({ filetype: 7, mode: 0o777 });
});

test("a directory that may create but not change modes still creates with the mode", () => {
  const { host, umask, openMode, mkdirMode, pathExt, setPathMode } = profileHost();
  expect(host.openRaw(3, "box", { oflags: 0 }).errno).not.toBe(0);
  expect(mkdirMode(3, "box", 0o755)).toBe(0);
  const attenuated = RIGHTS_ALL & ~RIGHTS_SET_MODE;
  const box = host.openRaw(3, "box", {
    oflags: O_DIRECTORY,
    base: attenuated,
    inheriting: attenuated,
  });
  expect(box.errno).toBe(0);
  expect(setPathMode(box.fd, ".", 0o700)).toBe(ENOTCAPABLE);
  umask(0o022);
  expect(openMode(box.fd, "file", O_CREAT | O_EXCL, 0o600, attenuated).errno).toBe(0);
  expect(mkdirMode(box.fd, "dir", 0o700)).toBe(0);
  expect(pathExt("box/file").mode).toBe(0o600);
  expect(pathExt("box/dir").mode).toBe(0o700);
});

test("the extended filestat reports each inode's own mode and owner, and none for a stream", () => {
  const { fs, openMode, pathExt, fdExt, preview1Padding } = profileHost();
  const root = fs.stat(fs.preopen("/"));
  expect(fdExt(3)).toEqual({
    filetype: 3,
    flags: 7,
    mode: root.mode!,
    uid: root.uid!,
    gid: root.gid!,
    blocks: 0n,
  });
  const opened = openMode(3, "owned", O_CREAT | O_EXCL, 0o644);
  expect(opened.errno).toBe(0);
  const owned = fs.stat(fs.handleForNode(fs.lookup("/owned")!));
  expect(fdExt(opened.fd)).toEqual({
    filetype: 4,
    flags: 7,
    mode: 0o644,
    uid: owned.uid!,
    gid: owned.gid!,
    blocks: 0n,
  });
  expect(pathExt("owned")).toEqual(fdExt(opened.fd));
  // Standard output is a terminal with no inode: no mode, no owner and no blocks, only the
  // console's device number (flag 16).
  expect(fdExt(1)).toMatchObject({ flags: 16, mode: 0, uid: 0, gid: 0, blocks: 0n });
  // Preview 1's own record keeps its padding zero.
  expect(preview1Padding("owned")).toEqual([0, 0, 0, 0, 0, 0, 0]);
});

test("core Wasi serves the profile imports only once the profile is installed", () => {
  const fs = new TestVfs();
  cleanup.push(() => fs.close());
  const host = createPathOpenHost(fs);
  cleanup.push(() => host.wasi.descriptors.dispose());
  expect(host.wasi.needsFilesystemExtension(statModule)).toBe(false);
  expect(host.wasi.needsFilesystemExtension(profileModule)).toBe(true);
  expect(() => host.wasi.imports(profileModule)).toThrow("runtime_fs.umask");
  installLibcProfile(host.wasi);
  expect(host.wasi.needsFilesystemExtension(profileModule)).toBe(false);
  expect(Object.keys(host.wasi.imports(profileModule).runtime_fs!)).toEqual(
    WebAssembly.Module.imports(profileModule)
      .filter((entry) => entry.module === "runtime_fs")
      .map((entry) => entry.name),
  );
});
