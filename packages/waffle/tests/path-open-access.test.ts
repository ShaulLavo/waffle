import { afterEach, expect, test } from "bun:test";
import { EACCES, EISDIR, EROFS, SUCCESS } from "../core/control/errno.js";
import {
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_WRITE,
} from "../core/rights.js";
import { O_WRITE } from "../core/wasi/constants.js";
import { installLibcProfile } from "../core/wasi/libc-profile.js";
import { NodeKinds } from "../core/node-kinds.js";
import { ACCESS_WRITE, checkInodeAccess } from "../vfs/permissions.js";
import { Errno, type VfsErrnoError } from "../vfs/errno.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { ROOT_CALLER } from "../vfs/types.js";
import { LOOKUP_SYMLINK_FOLLOW, O_DIRECTORY, O_TRUNC } from "../core/wasi/preview1-flags.js";
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js";
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js";
import { TestVfs } from "./vfs-test-fs.js";

// The filesystem's open decides a guest open's access, as Linux's may_open does: the caller's
// uid, the inode's owner and mode, and a read-only mount, which refuses a write before the mode
// is consulted, as a read-only Linux filesystem does. Every case is an open by name and reopens
// through /dev/fd/N and /proc/self/fd/N, through path_open_mode as Waffle's libc calls it.

const ROOT = 3;
const OWNER = 1000;
const SUPERUSER = 0;
const CONTENT = "hello";
const PATH_AT = 1024;
const OUT_AT = 2048;
const FD_NAMES = ["dev/fd", "proc/self/fd"] as const;
const ROUTES = ["by name", ...FD_NAMES] as const;

/** The libc's open modes: its access rights, and the profile's write intent for a write. */
const WRITE_ONLY = { label: "O_WRONLY", oflags: O_WRITE, rights: RIGHT_FD_WRITE } as const;
const TRUNCATING = { label: "O_RDONLY|O_TRUNC", oflags: O_TRUNC, rights: RIGHT_FD_READ } as const;
const READ_ONLY = { label: "O_RDONLY", oflags: 0, rights: RIGHT_FD_READ } as const;
type Mode = typeof WRITE_ONLY | typeof TRUNCATING | typeof READ_ONLY;

const openModeModule = guestModule("runtime_fs", [
  {
    name: "path_open_mode",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32", "i32"],
  },
]);
const setRightsModule = guestModule("wasi_snapshot_preview1", [
  { name: "fd_fdstat_set_rights", parameters: ["i32", "i64", "i64"] },
]);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

function guest(uid: number) {
  const fs = new TestVfs({ readOnlyBindAt: "/ro", uid });
  cleanups.push(() => fs.close());
  const host = createPathOpenHost(fs);
  cleanups.push(() => host.wasi.descriptors.dispose());
  installLibcProfile(host.wasi);
  const imports = (module: WebAssembly.Module) =>
    new WebAssembly.Instance(module, host.wasi.imports(module));
  const pathOpenMode = guestFunction(imports(openModeModule), "path_open_mode");
  const setRights = guestFunction(imports(setRightsModule), "fd_fdstat_set_rights");
  const view = () => new DataView(host.memory.buffer);
  /** `path_open_mode` of `path` from the root: its errno, and the descriptor it opened. */
  const open = (path: string, oflags: number, rights: bigint) => {
    const bytes = new TextEncoder().encode(path);
    new Uint8Array(host.memory.buffer).set(bytes, PATH_AT);
    const flags = LOOKUP_SYMLINK_FOLLOW;
    const errno = pathOpenMode(
      ROOT,
      flags,
      PATH_AT,
      bytes.length,
      oflags,
      rights,
      rights,
      0,
      0,
      OUT_AT,
    );
    return { errno, fd: errno === SUCCESS ? view().getUint32(OUT_AT, true) : -1 };
  };
  /** The errno of `mode`'s open of `path` along each route; the open closes again at once. */
  const openEachRoute = (
    path: string,
    mode: Mode,
    sourceOflags = 0,
    sourceRights = RIGHT_FD_READ,
  ) => {
    const source = open(path, sourceOflags, sourceRights);
    expect(source.errno).toBe(SUCCESS);
    const errnos = ROUTES.map((route) => {
      const name = route === "by name" ? path : `${route}/${source.fd}`;
      const opened = open(name, mode.oflags, mode.rights);
      if (opened.errno === SUCCESS) host.close(opened.fd);
      return { route, mode: mode.label, errno: opened.errno };
    });
    host.close(source.fd);
    return errnos;
  };
  const size = (path: string) => {
    const handle = fs.lookupHandle(path, true);
    return handle === undefined ? undefined : fs.stat(handle).size;
  };
  return { fs, host, open, setRights, openEachRoute, size };
}

/** `errno` for `mode` along every route. */
function everyRoute(mode: Mode, errno: number) {
  return ROUTES.map((route) => ({ route, mode: mode.label, errno }));
}

test("the owner's write or O_TRUNC open of a 0444 file fails with EACCES", () => {
  const g = guest(OWNER);
  g.fs.writeFile("/locked", CONTENT, 0o444);
  for (const mode of [WRITE_ONLY, TRUNCATING]) {
    expect(g.openEachRoute("locked", mode)).toEqual(everyRoute(mode, EACCES));
  }
  expect(g.size("/locked")).toBe(CONTENT.length);
});

test("a write or O_TRUNC open on a read-only mount fails with EROFS before the mode is checked", () => {
  for (const uid of [OWNER, SUPERUSER]) {
    const g = guest(uid);
    g.fs.writeFile("/locked", CONTENT, 0o444);
    g.fs.writeFile("/file", CONTENT, 0o644);
    for (const file of ["locked", "file"]) {
      for (const mode of [WRITE_ONLY, TRUNCATING]) {
        const observed = { uid, file, errnos: g.openEachRoute(`ro/${file}`, mode) };
        expect(observed).toEqual({ uid, file, errnos: everyRoute(mode, EROFS) });
      }
      expect(g.size(`/${file}`)).toBe(CONTENT.length);
    }
  }
});

test("the superuser's write and O_TRUNC opens of a 0444 file succeed", () => {
  const g = guest(SUPERUSER);
  g.fs.writeFile("/locked", CONTENT, 0o444);
  expect(g.openEachRoute("locked", WRITE_ONLY)).toEqual(everyRoute(WRITE_ONLY, SUCCESS));
  expect(g.openEachRoute("locked", TRUNCATING)).toEqual(everyRoute(TRUNCATING, SUCCESS));
  expect(g.size("/locked")).toBe(0);
});

test("a write or O_TRUNC open of a directory fails with EISDIR on either mount", () => {
  const g = guest(OWNER);
  g.fs.mkdirp("/dir");
  const directory = RIGHT_FD_READ | RIGHT_FD_READDIR;
  for (const path of ["dir", "ro/dir"]) {
    for (const mode of [WRITE_ONLY, TRUNCATING]) {
      const observed = { path, errnos: g.openEachRoute(path, mode, O_DIRECTORY, directory) };
      expect(observed).toEqual({ path, errnos: everyRoute(mode, EISDIR) });
    }
    const read = g.openEachRoute(path, READ_ONLY, O_DIRECTORY, directory);
    expect({ path, read }).toEqual({ path, read: everyRoute(READ_ONLY, SUCCESS) });
  }
});

test("a reopen never widens a descriptor whose rights were narrowed", () => {
  const g = guest(OWNER);
  g.fs.writeFile("/file", CONTENT, 0o644);
  const kept = RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET;
  const source = g.open("file", O_WRITE, kept | RIGHT_FD_WRITE);
  expect(source.errno).toBe(SUCCESS);
  // The inode would allow a write, but the descriptor gave its write right away.
  expect(g.setRights(source.fd, kept, kept)).toBe(SUCCESS);
  const reopen = (prefix: string, mode: Mode) => {
    const opened = g.open(`${prefix}/${source.fd}`, mode.oflags, mode.rights);
    if (opened.errno === SUCCESS) g.host.close(opened.fd);
    return { prefix, mode: mode.label, errno: opened.errno };
  };
  const observed = FD_NAMES.flatMap((prefix) =>
    [WRITE_ONLY, TRUNCATING, READ_ONLY].map((mode) => reopen(prefix, mode)),
  );
  const expected = FD_NAMES.flatMap((prefix) => [
    { prefix, mode: WRITE_ONLY.label, errno: EACCES },
    { prefix, mode: TRUNCATING.label, errno: EACCES },
    { prefix, mode: READ_ONLY.label, errno: SUCCESS },
  ]);
  expect(observed).toEqual(expected);
  expect(g.size("/file")).toBe(CONTENT.length);
  g.host.close(source.fd);
});

test("path_open_cooperative leaves access to the kernel's open too", () => {
  const g = guest(OWNER);
  g.fs.writeFile("/locked", CONTENT, 0o444);
  g.fs.writeFile("/file", CONTENT, 0o644);
  // The cooperative open asks for every right, so it is a read-write open.
  const errnos = {
    owner: g.host.openCooperative("locked").errno,
    ownerTruncating: g.host.openCooperative("locked", { oflags: O_TRUNC }).errno,
    readOnlyMount: g.host.openCooperative("ro/file").errno,
    readOnlyMountTruncating: g.host.openCooperative("ro/file", { oflags: O_TRUNC }).errno,
  };
  expect(errnos).toEqual({
    owner: EACCES,
    ownerTruncating: EACCES,
    readOnlyMount: EROFS,
    readOnlyMountTruncating: EROFS,
  });
  expect({ locked: g.size("/locked"), file: g.size("/file") }).toEqual({
    locked: CONTENT.length,
    file: CONTENT.length,
  });
});

test("the kernel's access check lets only the superuser write a 0444 file, and only off a read-only mount", async () => {
  // The guest tests above build their filesystems as the superuser, so they cannot run without
  // this rule; this checks it directly.
  const driver = new TmpfsDriver({ uid: OWNER, gid: OWNER });
  const root = await driver.getattr(ROOT_CALLER, driver.rootInode);
  const locked = { ...root, kind: NodeKinds.FILE, mode: 0o444 };
  const writable = { readOnly: false, noexec: false, nodev: false };
  const readOnly = { ...writable, readOnly: true };
  const errno = (uid: number, mountFlags: typeof writable) => {
    const caller = { uid, gid: uid, groups: [], contextKey: 0, umask: 0 };
    try {
      checkInodeAccess(caller, locked, ACCESS_WRITE, mountFlags);
      return 0;
    } catch (error) {
      return (error as VfsErrnoError).errno;
    }
  };
  expect({
    superuser: errno(SUPERUSER, writable),
    owner: errno(OWNER, writable),
    superuserReadOnly: errno(SUPERUSER, readOnly),
  }).toEqual({ superuser: 0, owner: Errno.EACCES, superuserReadOnly: Errno.EROFS });
});
